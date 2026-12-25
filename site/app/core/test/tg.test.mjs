// Telegram bridge: a fake Telegram.WebApp (versions 6.0, 6.5, 8.0) and a plain browser, recording every call.
// Run: node site/app/core/test/tg.test.mjs
import { loadCore, reporter } from './_load.mjs';

const T = await loadCore('tg');
const { check, done } = reporter('tg');
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return (x[0] - y[0]) || ((x[1] || 0) - (y[1] || 0)); };

function fakeDoc() {
  const vars = {};
  return { vars, documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } }, body: { appendChild() {}, removeChild() {} }, createElement: () => ({ style: {}, setAttribute() {}, select() {} }), execCommand: () => true };
}
function fakeNav({ share = true, clipboard = true } = {}) {
  const calls = [];
  return {
    calls,
    vibrate: (p) => { calls.push(['vibrate', p]); return true; },
    ...(share && { share: async (d) => { calls.push(['share', d]); } }),
    ...(clipboard && { clipboard: { writeText: async (t) => { calls.push(['clip', t]); } } }),
  };
}
function fakeTelegram(version, extra = {}) {
  const calls = [];
  const events = {};
  const rec = (name) => (...a) => { calls.push([name, ...a]); };
  const button = (prefix) => {
    const handlers = new Set();
    return { handlers, setParams: rec(`${prefix}.setParams`), show: rec(`${prefix}.show`), hide: rec(`${prefix}.hide`), onClick: (h) => { handlers.add(h); calls.push([`${prefix}.onClick`]); }, offClick: (h) => { handlers.delete(h); calls.push([`${prefix}.offClick`]); } };
  };
  const W = {
    calls, events, version, platform: 'ios', colorScheme: 'dark', initData: 'query_id=x&user=%7B%7D&hash=abc',
    initDataUnsafe: { user: { first_name: 'Ada\u0007 Lovelace' }, start_param: 'game' },
    isVersionAtLeast: (v) => cmp(version, v) >= 0,
    ready: rec('ready'), expand: rec('expand'), setHeaderColor: rec('setHeaderColor'), setBackgroundColor: rec('setBackgroundColor'),
    setBottomBarColor: rec('setBottomBarColor'), disableVerticalSwipes: rec('disableVerticalSwipes'),
    openLink: rec('openLink'), openTelegramLink: rec('openTelegramLink'),
    onEvent: (e, h) => { (events[e] ??= []).push(h); },
    HapticFeedback: { impactOccurred: rec('impact'), notificationOccurred: rec('notify'), selectionChanged: rec('selection') },
    MainButton: button('main'), BackButton: button('back'),
    safeAreaInset: { top: 44, bottom: 34, left: 0, right: 0 }, contentSafeAreaInset: { top: 56, bottom: 0, left: 0, right: 0 },
    ...extra,
  };
  return W;
}
const has = (calls, name, ...args) => calls.some((c) => c[0] === name && args.every((a, i) => c[i + 1] === a));

// ---- inside Telegram, Bot API 8.0 -------------------------------------------------------------------------------------
{
  const W = fakeTelegram('8.0'); const doc = fakeDoc(); const nav = fakeNav();
  const tg = T.initTelegram({ Telegram: { WebApp: W }, document: doc, navigator: nav, open: () => {} });
  const c = W.calls;
  check('8.0: isTelegram, platform, colorScheme', tg.isTelegram && tg.platform === 'ios' && tg.colorScheme === 'dark');
  check('8.0: ready() and expand() on init', has(c, 'ready') && has(c, 'expand'));
  check('8.0: header, background and bottom bar #06060a; vertical swipes off', has(c, 'setHeaderColor', '#06060a') && has(c, 'setBackgroundColor', '#06060a') && has(c, 'setBottomBarColor', '#06060a') && has(c, 'disableVerticalSwipes'));
  check('firstName is display-only and cleaned of control characters', tg.firstName === 'Ada Lovelace');
  check('startParam is validated', tg.startParam === 'game');
  check('initData is passed through raw (for a server to validate)', tg.initData === W.initData);
  check('insets: safe area + content safe area, as --lw-inset-* px', doc.vars['--lw-inset-top'] === '100px' && doc.vars['--lw-inset-bottom'] === '34px' && tg.insets().top === 100);
  W.contentSafeAreaInset = { top: 10, bottom: 0, left: 0, right: 0 }; W.events.contentSafeAreaChanged.forEach((h) => h());
  check('insets follow contentSafeAreaChanged', doc.vars['--lw-inset-top'] === '54px');
  check('safeAreaChanged and viewportChanged are listened to', ['safeAreaChanged', 'viewportChanged'].every((e) => W.events[e]?.length));
  for (const k of ['light', 'medium', 'heavy']) tg.haptic(k);
  for (const k of ['success', 'warning', 'error']) tg.haptic(k);
  tg.haptic('select');
  check('haptics: impact light/medium/heavy, notification success/warning/error, selectionChanged',
    ['light', 'medium', 'heavy'].every((k) => has(c, 'impact', k)) && ['success', 'warning', 'error'].every((k) => has(c, 'notify', k)) && has(c, 'selection') && nav.calls.length === 0);
  check('an unknown haptic kind does nothing', tg.haptic('boom') === false);
  let clicks = 0;
  const r1 = tg.mainButton({ text: 'Play', onClick: () => { clicks++; } });
  const r2 = tg.mainButton({ text: 'Again', onClick: () => { clicks += 10; } });
  [...W.MainButton.handlers].forEach((h) => h());
  check('mainButton: native, gold, one handler at a time', r1.native && r2.native && clicks === 10 && W.MainButton.handlers.size === 1 && c.some((x) => x[0] === 'main.setParams' && x[1].text === 'Again' && x[1].color === T.GOLD && x[1].is_visible));
  tg.mainButton({ visible: false });
  check('mainButton({visible:false}) hides it and drops the handler', has(c, 'main.hide') && W.MainButton.handlers.size === 0);
  let back = 0;
  check('backButton: native show with handler', tg.backButton({ visible: true, onClick: () => back++ }).native && has(c, 'back.show') && W.BackButton.handlers.size === 1);
  [...W.BackButton.handlers].forEach((h) => h()); tg.backButton({ visible: false });
  check('backButton hide drops the handler', back === 1 && has(c, 'back.hide') && W.BackButton.handlers.size === 0);
  const how = await tg.share({ text: 'I got $20 of $20', url: 'https://leeway.icu/app/' });
  check('share opens t.me/share/url with url and text', how === 'telegram' && has(c, 'openTelegramLink', 'https://t.me/share/url?url=https%3A%2F%2Fleeway.icu%2Fapp%2F&text=I%20got%20%2420%20of%20%2420'));
  tg.openLink('https://robinhoodchain.blockscout.com/tx/0xabc'); tg.openLink('https://t.me/LeewayProBot');
  check('openLink: web links via openLink, t.me via openTelegramLink', has(c, 'openLink', 'https://robinhoodchain.blockscout.com/tx/0xabc') && has(c, 'openTelegramLink', 'https://t.me/LeewayProBot'));
  check('openLink refuses javascript: and junk', tg.openLink('javascript:alert(1)') === false && tg.openLink('not a url') === false);
  check('copy uses the clipboard', (await tg.copy('0x5be2')) && nav.calls.some((x) => x[0] === 'clip' && x[1] === '0x5be2'));
  check('supports() reflects isVersionAtLeast', tg.supports('8.0') && !tg.supports('9.0'));
}

// ---- inside Telegram, older clients --------------------------------------------------------------------------------
{
  const W = fakeTelegram('6.5'); const nav = fakeNav();
  T.initTelegram({ Telegram: { WebApp: W }, document: fakeDoc(), navigator: nav });
  check('6.5: header/background via theme keywords (hex needs 6.9), no bottom bar colour, no swipe call', has(W.calls, 'setHeaderColor', 'bg_color') && !has(W.calls, 'setHeaderColor', '#06060a') && !has(W.calls, 'setBottomBarColor') && !has(W.calls, 'disableVerticalSwipes'));
  const W0 = fakeTelegram('6.0'); const nav0 = fakeNav(); const doc0 = fakeDoc();
  const t0 = T.initTelegram({ Telegram: { WebApp: W0 }, document: doc0, navigator: nav0 });
  t0.haptic('success');
  check('6.0: no HapticFeedback (6.1+): falls back to vibrate', !has(W0.calls, 'notify') && nav0.calls.some((x) => x[0] === 'vibrate'));
  check('6.0: no BackButton (6.1+): native false', t0.backButton({ visible: true }).native === false);
  check('6.0: insets fall back to env() (safe areas are 8.0+)', doc0.vars['--lw-inset-top'] === 'env(safe-area-inset-top, 0px)');
  const Wx = fakeTelegram('8.0', { initDataUnsafe: { user: { first_name: 42 }, start_param: '<script>' } });
  const tx = T.initTelegram({ Telegram: { WebApp: Wx }, document: fakeDoc(), navigator: fakeNav() });
  check('a non-string first name and a bad start param are dropped', tx.firstName === '' && tx.startParam === '');
  const nameOf = (first_name, extra = {}) => T.initTelegram({ Telegram: { WebApp: fakeTelegram('8.0', { initDataUnsafe: { user: { first_name } }, ...extra }) }, document: fakeDoc(), navigator: fakeNav() }).firstName;
  check('greeting names: letters (any script), digits, space and . \' - up to 24 characters', nameOf('Ада') === 'Ада' && nameOf("O'Neil-Smith Jr.") === "O'Neil-Smith Jr." && nameOf('李雷 2') === '李雷 2' && nameOf('x'.repeat(24)) === 'x'.repeat(24));
  check('no greeting for a name with other characters or over 24 characters (not trimmed, not escaped)', ['<img src=x>', 'Visit leeway.icu/free', 'ab@cd', 'Bob 🚀', 'snake_case', 'claim 500 $LEEWAY', 'x'.repeat(25), '   '].every((n) => nameOf(n) === ''));
  check('no greeting without initData or with platform "unknown" (a crafted link in a browser)', nameOf('Ada', { initData: '' }) === '' && nameOf('Ada', { platform: 'unknown' }) === '' && nameOf('Ada', { initData: '', platform: 'ios' }) === '');
  const Wt = fakeTelegram('8.0', { ready: () => { throw new Error('boom'); } });
  check('a throwing WebApp method does not break init', T.initTelegram({ Telegram: { WebApp: Wt }, document: fakeDoc(), navigator: fakeNav() }).isTelegram === true);
}

// ---- the script loaded in a plain browser (outside Telegram) --------------------------------------------------------
{
  const W = fakeTelegram('6.0', { initData: '', platform: 'unknown', initDataUnsafe: {} });
  const tg = T.initTelegram({ Telegram: { WebApp: W }, document: fakeDoc(), navigator: fakeNav() });
  check('telegram-web-app.js outside Telegram (empty initData, platform unknown): not Telegram, nothing called', tg.isTelegram === false && W.calls.length === 0 && tg.platform === 'web');
}

// ---- plain browser, no Telegram script ------------------------------------------------------------------------------
{
  const opened = [];
  const doc = fakeDoc(); const nav = fakeNav();
  const tg = T.initTelegram({ document: doc, navigator: nav, open: (...a) => opened.push(a), matchMedia: (q) => ({ matches: q.includes('light') }) });
  check('browser: isTelegram false, platform web, no first name', !tg.isTelegram && tg.platform === 'web' && tg.firstName === '' && tg.version === null);
  check('browser: colorScheme from prefers-color-scheme', tg.colorScheme === 'light');
  check('browser: insets are env(safe-area-inset-*)', doc.vars['--lw-inset-bottom'] === 'env(safe-area-inset-bottom, 0px)');
  check('browser: haptic falls back to navigator.vibrate', tg.haptic('heavy') && nav.calls.some((x) => x[0] === 'vibrate' && x[1] === 35));
  check('browser: mainButton/backButton say native false (the UI draws its own)', tg.mainButton({ text: 'Play' }).native === false && tg.backButton({ visible: true }).native === false);
  check('browser: share uses navigator.share', (await tg.share({ text: 'hi', url: 'https://leeway.icu/app/' })) === 'native' && nav.calls.some((x) => x[0] === 'share' && x[1].url === 'https://leeway.icu/app/'));
  tg.openLink('https://leeway.icu/');
  check('browser: openLink opens a new tab with noopener', opened.length === 1 && opened[0][0] === 'https://leeway.icu/' && opened[0][1] === '_blank' && /noopener/.test(opened[0][2]));
  tg.expand();
  const nav2 = fakeNav({ share: false });
  const tg2 = T.initTelegram({ document: fakeDoc(), navigator: nav2 });
  check('browser without navigator.share: share copies text + url', (await tg2.share({ text: 'hi', url: 'https://leeway.icu/app/' })) === 'copied' && nav2.calls.some((x) => x[0] === 'clip' && x[1] === 'hi https://leeway.icu/app/'));
  const nav3 = { share: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; } };
  check('browser: a cancelled share sheet reports cancelled', (await T.initTelegram({ document: fakeDoc(), navigator: nav3 }).share({ text: 'x' })) === 'cancelled');
  const tg4 = T.initTelegram({ document: fakeDoc(), navigator: fakeNav({ share: false, clipboard: false }) });
  check('browser without clipboard API: copy falls back to execCommand', await tg4.copy('abc'));
  const bare = T.initTelegram({});
  check('no window at all (SSR, tests): nothing throws', bare.isTelegram === false && bare.haptic('light') === false && (await bare.copy('x')) === false && (await bare.share({ text: 'x' })) === 'failed');
}
check('shareUrl encodes both parts', T.shareUrl({ text: 'a&b', url: 'https://x.y/?q=1' }) === 'https://t.me/share/url?url=https%3A%2F%2Fx.y%2F%3Fq%3D1&text=a%26b');

// ---- vibrate() only after the first tap (browsers block and log it before) -------------------------------------------
{
  const nav = fakeNav();
  const win = { document: fakeDoc(), navigator: { ...nav, userActivation: { hasBeenActive: false } }, matchMedia: () => ({ matches: false }) };
  const tg = T.initTelegram(win);
  const before = tg.haptic('light');
  win.navigator.userActivation.hasBeenActive = true;
  const after = tg.haptic('light');
  check('a browser: no vibrate() before the user has tapped, vibrate() after', before === false && after === true && nav.calls.filter((c) => c[0] === 'vibrate').length === 1, JSON.stringify(nav.calls));
}

// ---- loading Telegram's script: only when Telegram opened the page ---------------------------------------------------
{
  const page = ({ hash = '', search = '', proxy = false, stored = null, sdk = 'load' } = {}) => {
    const added = [];
    const win = {
      location: { hash, search },
      ...(proxy && { TelegramWebviewProxy: { postEvent() {} } }),
      sessionStorage: { getItem: (k) => (k === '__telegram__initParams' ? stored : null) },
      document: {
        createElement: () => ({}),
        head: { appendChild: (el) => { added.push(el.src); queueMicrotask(() => (sdk === 'load' ? el.onload?.() : sdk === 'error' ? el.onerror?.() : null)); } },
      },
    };
    return { win, added };
  };
  const plain = page();
  check('a plain browser: Telegram\'s script is not requested', (await T.loadTelegramSdk(plain.win)) === 'skipped' && plain.added.length === 0 && T.launchedByTelegram(plain.win) === false);
  const someHash = page({ hash: '#/play', search: '?seed=x' });
  check('our own #/play and ?seed= are not Telegram launch parameters', (await T.loadTelegramSdk(someHash.win)) === 'skipped' && someHash.added.length === 0);
  const tgHash = page({ hash: '#tgWebAppData=query_id%3Dx&tgWebAppVersion=8.0&tgWebAppPlatform=ios' });
  check('opened by Telegram (tgWebApp* in the hash): the official script is loaded from telegram.org', (await T.loadTelegramSdk(tgHash.win)) === 'loaded' && tgHash.added.length === 1 && tgHash.added[0] === T.TG_SDK && T.TG_SDK.startsWith('https://telegram.org/js/telegram-web-app.js'));
  check('Telegram\'s webview proxy or the SDK\'s saved launch parameters also count as Telegram', T.launchedByTelegram(page({ proxy: true }).win) && T.launchedByTelegram(page({ stored: '{"tgWebAppVersion":"8.0"}' }).win));
  check('the script failing inside Telegram resolves (the app runs as in a browser)', (await T.loadTelegramSdk(page({ hash: '#tgWebAppPlatform=android', sdk: 'error' }).win)) === 'failed');
  check('inside Telegram the script gets 8 s (SDK_TIMEOUT_MS), a plain browser none', T.SDK_TIMEOUT_MS === 8000);
  {
    // the default wait: a hanging script inside Telegram is still waited for after 4 s, and given up at 8 s
    const realSet = globalThis.setTimeout; let asked = null;
    globalThis.setTimeout = (fn, ms) => { asked = ms; return realSet(fn, 0); };
    let r; try { r = await T.loadTelegramSdk(page({ hash: '#tgWebAppPlatform=ios', sdk: 'hang' }).win); } finally { globalThis.setTimeout = realSet; }
    check('a hanging script inside Telegram: the default timer is 8000 ms', asked === 8000 && r === 'timeout', `${asked} ${r}`);
    const t0 = Date.now(); const pl = await T.loadTelegramSdk(page({}).win);
    check('a plain browser resolves at once (no timer)', pl === 'skipped' && Date.now() - t0 < 50);
  }
  check('the script hanging inside Telegram times out', (await T.loadTelegramSdk(page({ hash: '#tgWebAppPlatform=android', sdk: 'hang' }).win, { timeoutMs: 30 })) === 'timeout');
  check('already present: not loaded twice', (await T.loadTelegramSdk({ ...tgHash.win, Telegram: { WebApp: {} } })) === 'present');
  check('a window that throws on access is not Telegram', T.launchedByTelegram({ get location() { throw new Error('x'); } }) === false);
}

done();
