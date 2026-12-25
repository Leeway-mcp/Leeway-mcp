// ctx.tg (shell/tgx.js) over the real core/tg.js bridge: a plain browser and a fake Telegram.WebApp 8.0.
// Run: node site/app/shell/test/tgx.test.mjs
import { loadShell, reporter } from './_load.mjs';
import { loadCore } from '../../core/test/_load.mjs';

const X = await loadShell('tgx');
const T = await loadCore('tg');
const { check, done } = reporter('shell tgx');
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return (x[0] - y[0]) || ((x[1] || 0) - (y[1] || 0)); };
const doc = () => ({ documentElement: { style: { setProperty() {} } }, body: { appendChild() {}, removeChild() {} }, createElement: () => ({ style: {}, setAttribute() {}, select() {} }) });
function fakeW(user = { first_name: 'Ada', username: 'ada_l', language_code: 'en' }, extra = {}) {
  const calls = [];
  const rec = (n) => (...a) => calls.push([n, ...a]);
  const button = (p) => { const hs = new Set(); return { hs, setParams: rec(`${p}.setParams`), show: rec(`${p}.show`), hide: rec(`${p}.hide`), onClick: (h) => hs.add(h), offClick: (h) => hs.delete(h) }; };
  return { calls, version: '8.0', platform: 'ios', colorScheme: 'light', initData: 'query_id=1&hash=ab', initDataUnsafe: { user, start_param: 'crew' },
    themeParams: { bg_color: '#FFFFFF', text_color: '#000000', button_color: 'url(javascript:alert(1))', link_color: 'red' },
    isVersionAtLeast: (v) => cmp('8.0', v) >= 0, ready: rec('ready'), expand: rec('expand'), setHeaderColor() {}, setBackgroundColor() {}, setBottomBarColor() {}, disableVerticalSwipes() {}, onEvent() {},
    HapticFeedback: { impactOccurred: rec('impact'), notificationOccurred: rec('notify'), selectionChanged: rec('select') }, MainButton: button('main'), BackButton: button('back'), openLink: rec('openLink'), openTelegramLink: rec('openTelegramLink'), ...extra };
}
const make = (W) => { const win = { Telegram: W ? { WebApp: W } : undefined, document: doc(), navigator: {}, open() {} }; const bridge = T.initTelegram(win); return { bridge, win }; };

// ---- a plain browser -------------------------------------------------------------------------------------------------------
{
  const { bridge, win } = make(null);
  const fb = []; const fallback = { showMain: (o) => fb.push(['show', o]), hideMain: () => fb.push(['hide']) };
  const tg = X.createTg({ bridge, win, fallback });
  check('browser: inTelegram false, no initData, no user, platform web', tg.inTelegram === false && tg.initData === '' && tg.user === null && tg.platform === 'web');
  check('browser: theme is dark with no Telegram params', tg.theme.scheme === 'dark' && Object.keys(tg.theme.params).length === 0);
  const a = tg.forScreen('console');
  const r = a.mainButton({ text: 'Approve', onClick: () => {} });
  check('browser: mainButton shows the in-page stand-in (native false)', r.native === false && fb[0][0] === 'show' && fb[0][1].text === 'Approve');
  a.mainButton({ show: false });
  check('browser: mainButton({ show: false }) hides it', fb[1][0] === 'hide');
  let took = 'unset';
  const b = tg.forScreen('crew', { onBack: (fn) => { took = fn; } });
  const br = b.backButton(() => 1);
  check('browser: backButton(fn) hands Back to the screen (native false)', br.native === false && typeof took === 'function');
  b.backButton(null);
  check('browser: backButton(null) gives it back', took === null);
  const opened = []; win.open = (u) => opened.push(u);
  check('browser: openTelegramLink and openLink fall back to window.open', tg.openTelegramLink('https://t.me/LeewayProBot') === true && tg.openLink('https://leeway.icu/docs.html') === true && opened.join() === 'https://t.me/LeewayProBot,https://leeway.icu/docs.html');
  check('browser: ready() and haptic() never throw', (tg.ready(), tg.ready(), true) && typeof tg.haptic('light') === 'boolean' && tg.haptic('nope') === false);
}

// ---- inside Telegram 8.0 ---------------------------------------------------------------------------------------------------
{
  const W = fakeW();
  const { bridge, win } = make(W);
  const tg = X.createTg({ bridge, win });
  check('telegram: inTelegram, raw initData kept for the server', tg.inTelegram === true && tg.initData === 'query_id=1&hash=ab');
  check('telegram: user is display-only and plain (first name, username, language)', tg.user.firstName === 'Ada' && tg.user.username === 'ada_l' && tg.user.languageCode === 'en' && Object.isFrozen(tg.user));
  check('telegram: user id only when it is a positive safe integer (Setup offers it as the chat id; review 18ba F10)', tg.user.id === null && X.createTg(make(fakeW({ first_name: 'Ada', id: 4242 }))).user.id === 4242 && X.createTg(make(fakeW({ first_name: 'Ada', id: -1 }))).user.id === null && X.createTg(make(fakeW({ first_name: 'Ada', id: '7' }))).user.id === null);
  check('telegram: theme keeps only #rrggbb values, lower-cased', tg.theme.scheme === 'light' && tg.theme.params.bg_color === '#ffffff' && !('button_color' in tg.theme.params) && !('link_color' in tg.theme.params));
  check('telegram: startParam passes through core/tg.js\'s check', tg.startParam === 'crew');
  W.calls.length = 0;
  tg.ready(); tg.ready();
  check('telegram: ready() calls WebApp.ready once', W.calls.filter((c) => c[0] === 'ready').length === 1);
  const a = tg.forScreen('console'), b = tg.forScreen('crew');
  const r = a.mainButton({ text: 'Approve \u202e$5', onClick: () => {} });
  check('telegram: mainButton is native, with invisible characters stripped from the label', r.native === true && W.calls.some((c) => c[0] === 'main.setParams' && c[1].text === 'Approve $5') && W.calls.some((c) => c[0] === 'main.show'));
  check('telegram: an empty label becomes Continue', (a.mainButton({ text: '\u200b', onClick() {} }), W.calls.filter((c) => c[0] === 'main.setParams').slice(-1)[0][1].text) === 'Continue');
  b.mainButton({ text: 'Link pass', onClick() {} });
  W.calls.length = 0;
  a.release();
  check('telegram: releasing a screen that no longer owns the main button leaves it alone', !W.calls.some((c) => c[0] === 'main.hide'));
  b.pause();
  check('telegram: pausing the owner hides the main button', W.calls.some((c) => c[0] === 'main.hide'));
  W.calls.length = 0;
  check('telegram: a released facade is inert', a.mainButton({ text: 'x', onClick() {} }).native === true && W.calls.length === 0);
  check('telegram: backButton is native on 8.0', b.backButton(() => {}).native === true);
  W.calls.length = 0;
  check('telegram: openTelegramLink opens t.me links through WebApp.openTelegramLink', tg.openTelegramLink('https://t.me/LeewayProBot') === true && W.calls.some((c) => c[0] === 'openTelegramLink' && c[1] === 'https://t.me/LeewayProBot'));
  check('telegram: openTelegramLink refuses other hosts; openLink takes them', tg.openTelegramLink('https://leeway.icu/') === false && tg.openLink('https://leeway.icu/') === true && W.calls.some((c) => c[0] === 'openLink'));
  check('telegram: openLink refuses javascript: URLs', tg.openLink('javascript:alert(1)') === false);
}

// ---- the greeting name: core/tg.js's rule (review F5) ----------------------------------------------------------------------
for (const [raw, want] of [['Ada', 'Ada'], ['Анна-Мария', 'Анна-Мария'], ["O'Brien", "O'Brien"], ['claim 500 $LEEWAY at evil.example', ''], ['evil.example/x', ''], ['@admin', ''], ['A'.repeat(25), ''], ['\u202eAda', '']]) {
  const { bridge, win } = make(fakeW({ first_name: raw }));
  const tg = X.createTg({ bridge, win });
  check(`name ${JSON.stringify(raw).slice(0, 30)} -> ${JSON.stringify(want)}`, tg.user.firstName === want, JSON.stringify(tg.user.firstName));
}
{
  const { bridge, win } = make(fakeW({ first_name: 'Ada' }, { initData: '', platform: 'unknown' }));
  const tg = X.createTg({ bridge, win });
  check('no initData and an unknown platform (the SDK outside Telegram): no user at all', tg.user === null);
}
check('sanitizeUsername: Telegram usernames only', X.sanitizeUsername('ada_l') === 'ada_l' && X.sanitizeUsername('a b') === '' && X.sanitizeUsername('abc') === '' && X.sanitizeUsername(5) === '');
done();
