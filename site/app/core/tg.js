// Leeway Mini App: Telegram WebApp bridge with a plain-browser fallback. No DOM rendering here: the UI layer
// (site/app/, branch feat/miniapp) calls these functions and draws everything itself.
//
// Contract target: the Telegram Mini Apps docs (core.telegram.org/bots/webapps) as read on 2026-12-15, which document
// features up to Bot API 9.6 (changelog up to Bot API 10.1). Every call below is gated on the version that added it,
// so an older Telegram client degrades instead of throwing:
//   ready, expand, colorScheme, themeParams, initData(Unsafe), MainButton  any version
//   HapticFeedback, BackButton, openLink, openTelegramLink                  6.1+
//   platform                                                                6.4+
//   setHeaderColor / setBackgroundColor with any #RRGGBB                    6.9+ (6.1-6.8 accepted theme keywords only)
//   disableVerticalSwipes                                                   7.7+
//   setBottomBarColor                                                       7.10+
//   safeAreaInset, contentSafeAreaInset (+ their change events)             8.0+
//
// Telegram's official script (TG_SDK) is loaded by loadTelegramSdk() ONLY when Telegram opened the page (it passes
// tgWebApp* launch parameters in the URL, or injects its webview proxy). In a plain browser the app makes no request
// to any host but leeway.icu, and index.html carries no third-party <script> tag. main.js awaits the loader before it
// changes location.hash (the script reads its launch parameters from the hash). If the script cannot be loaded inside
// Telegram, the app runs as in a browser (no native buttons, no haptics) instead of failing.
// Even when loaded outside Telegram that script defines window.Telegram.WebApp (with empty initData and platform
// "unknown"), so isTelegram is decided from initData/platform, not from the object's presence.
//
// initDataUnsafe (firstName, startParam) is NOT verified here and must never grant anything: display it with
// textContent only. Verification belongs on a server (docs/MINIAPP.md, "Crew Pass holders").

export const TG_SDK = 'https://telegram.org/js/telegram-web-app.js?65';
// how long Telegram's script may take, only when Telegram opened the page (a plain browser never waits): 8 s, so a
// slow phone network does not boot a Telegram session as a plain browser
export const SDK_TIMEOUT_MS = 8000;

/** True when Telegram opened this page: launch parameters in the URL, Telegram's webview proxy, or the SDK's own copy
 * of the launch parameters from an earlier load in this webview session. */
export function launchedByTelegram(win = globalThis.window ?? globalThis) {
  try {
    const loc = win?.location;
    if (/(?:^|[#?&])tgWebApp(?:Data|Version|Platform)=/.test(`${loc?.hash ?? ''}&${(loc?.search ?? '').replace(/^\?/, '')}`)) return true;
    if (win?.TelegramWebviewProxy) return true;
    return Boolean(win?.sessionStorage?.getItem('__telegram__initParams'));
  } catch { return false; }
}

/** Loads Telegram's script when Telegram opened the page; resolves (never rejects) to 'loaded', 'present', 'skipped',
 * 'failed' or 'timeout'. */
export function loadTelegramSdk(win = globalThis.window ?? globalThis, { timeoutMs = SDK_TIMEOUT_MS } = {}) {
  if (win?.Telegram?.WebApp) return Promise.resolve('present');
  if (!launchedByTelegram(win)) return Promise.resolve('skipped');
  const doc = win?.document;
  if (!doc?.createElement || !doc.head) return Promise.resolve('failed');
  return new Promise((resolve) => {
    const s = doc.createElement('script');
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    s.onload = () => { clearTimeout(timer); resolve('loaded'); };
    s.onerror = () => { clearTimeout(timer); resolve('failed'); };
    s.src = TG_SDK;
    doc.head.appendChild(s);
  });
}

export const BG = '#06060a';
export const GOLD = '#e7b94f';
export const TARGET_BOT_API = '9.6';

const IMPACT = { light: 'light', medium: 'medium', heavy: 'heavy' };
const NOTIFY = { success: 'success', warning: 'warning', error: 'error' };
const VIBRATE = { light: 10, medium: 20, heavy: 35, select: 5, success: [15, 40, 15], warning: [30, 40, 30], error: [50, 30, 50] };
export const HAPTIC_KINDS = Object.freeze(['light', 'medium', 'heavy', 'success', 'warning', 'error', 'select']);

const isHttpUrl = (u) => { try { const p = new URL(String(u)); return p.protocol === 'https:' || p.protocol === 'http:'; } catch { return false; } };
const isTmeUrl = (u) => { try { const p = new URL(String(u)); return p.protocol === 'https:' && (p.hostname === 't.me' || p.hostname === 'telegram.me'); } catch { return false; } };
// the greeting name (review F5): letters of any script, digits, space and . ' - only, at most 24 characters
const NAME_OK = /^[\p{L}\p{N} .'-]{1,24}$/u;
const clean = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

/** The t.me share link Telegram documents for sharing a URL with text: https://t.me/share/url?url=…&text=… */
export function shareUrl({ text = '', url = '' } = {}) {
  return `https://t.me/share/url?url=${encodeURIComponent(String(url))}&text=${encodeURIComponent(String(text))}`;
}

/**
 * Sets up the page for Telegram (ready, expand, colours, swipes, safe-area CSS variables) and returns the bridge.
 * `win` is for tests; the page calls initTelegram() with no argument.
 */
export function initTelegram(win = globalThis.window ?? globalThis) {
  const W = win?.Telegram?.WebApp ?? null;
  const nav = win?.navigator ?? null;
  const doc = win?.document ?? null;
  const isTelegram = Boolean(W && (W.initData || (W.platform && W.platform !== 'unknown')));
  const at = (v) => {
    if (!isTelegram) return false;
    try { return typeof W.isVersionAtLeast === 'function' ? Boolean(W.isVersionAtLeast(v)) : false; } catch { return false; }
  };
  const tryCall = (fn) => { try { return fn(); } catch { return undefined; } };

  // ---- page setup ----------------------------------------------------------------------------------------------
  if (isTelegram) {
    tryCall(() => W.ready());
    tryCall(() => W.expand());
    if (at('6.9')) { tryCall(() => W.setHeaderColor(BG)); tryCall(() => W.setBackgroundColor(BG)); }
    else if (at('6.1')) { tryCall(() => W.setHeaderColor('bg_color')); tryCall(() => W.setBackgroundColor('bg_color')); }
    if (at('7.10')) tryCall(() => W.setBottomBarColor(BG));
    if (at('7.7')) tryCall(() => W.disableVerticalSwipes());
  }

  // Insets: --lw-inset-{top,right,bottom,left} = device safe area + Telegram's own controls (contentSafeAreaInset),
  // in px inside Telegram 8.0+, and env(safe-area-inset-*) in a browser. Telegram also sets its own
  // --tg-safe-area-inset-* and --tg-content-safe-area-inset-* variables; these combine them for the UI.
  const insets = () => {
    if (isTelegram && at('8.0')) {
      const s = W.safeAreaInset || {}, c = W.contentSafeAreaInset || {};
      const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      return { top: n(s.top) + n(c.top), right: n(s.right) + n(c.right), bottom: n(s.bottom) + n(c.bottom), left: n(s.left) + n(c.left), source: 'telegram' };
    }
    return { top: 0, right: 0, bottom: 0, left: 0, source: 'env' };
  };
  const applyInsets = () => {
    const st = doc?.documentElement?.style;
    if (!st || typeof st.setProperty !== 'function') return;
    const i = insets();
    for (const side of ['top', 'right', 'bottom', 'left']) {
      st.setProperty(`--lw-inset-${side}`, i.source === 'telegram' ? `${i[side]}px` : `env(safe-area-inset-${side}, 0px)`);
    }
  };
  applyInsets();
  if (isTelegram && typeof W.onEvent === 'function') {
    for (const ev of ['safeAreaChanged', 'contentSafeAreaChanged', 'viewportChanged', 'fullscreenChanged']) tryCall(() => W.onEvent(ev, applyInsets));
  }

  // ---- identity and look (display only) ------------------------------------------------------------------------
  const user = isTelegram ? W.initDataUnsafe?.user : null;
  // The greeting name (display only, never trusted): only with initData and a real platform, and only letters, digits,
  // space and . ' - of at most 24 characters, else no greeting at all (never a trimmed or escaped variant). A crafted
  // #tgWebAppData link opened in a browser can still set such a name, but with no URL, handle or $ amount in it (no / : @
  // $ _), and at most 24 characters long (review F5).
  const greetable = isTelegram && typeof W.initData === 'string' && W.initData.length > 0 && typeof W.platform === 'string' && W.platform !== '' && W.platform !== 'unknown';
  const nameRaw = greetable ? clean(user?.first_name, 64) : '';
  const firstName = NAME_OK.test(nameRaw) ? nameRaw : '';
  const startRaw = isTelegram ? W.initDataUnsafe?.start_param : null;
  const startParam = typeof startRaw === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(startRaw) ? startRaw : '';
  let colorScheme = 'dark';
  if (isTelegram && (W.colorScheme === 'light' || W.colorScheme === 'dark')) colorScheme = W.colorScheme;
  else if (!isTelegram) tryCall(() => { if (win.matchMedia?.('(prefers-color-scheme: light)')?.matches) colorScheme = 'light'; });
  const platform = isTelegram ? (typeof W.platform === 'string' && W.platform ? W.platform : 'unknown') : 'web';

  // ---- haptics -------------------------------------------------------------------------------------------------
  function haptic(kind) {
    if (!HAPTIC_KINDS.includes(kind)) return false;
    if (isTelegram && at('6.1') && W.HapticFeedback) {
      return tryCall(() => {
        if (IMPACT[kind]) W.HapticFeedback.impactOccurred(IMPACT[kind]);
        else if (NOTIFY[kind]) W.HapticFeedback.notificationOccurred(NOTIFY[kind]);
        else W.HapticFeedback.selectionChanged();
        return true;
      }) ?? false;
    }
    // browsers block (and log) vibrate() before the first tap: skip it until the user has interacted
    if (nav?.userActivation && !nav.userActivation.hasBeenActive) return false;
    if (nav && typeof nav.vibrate === 'function') return tryCall(() => nav.vibrate(VIBRATE[kind])) !== undefined;
    return false;
  }

  // ---- bottom (main) button: one handler at a time --------------------------------------------------------------
  let mainHandler = null;
  function mainButton({ text = '', onClick = null, visible = true } = {}) {
    if (!isTelegram || !W.MainButton) return { native: false };
    const B = W.MainButton;
    if (mainHandler) { tryCall(() => B.offClick(mainHandler)); mainHandler = null; }
    if (!visible) { tryCall(() => B.hide()); return { native: true }; }
    const params = { text: clean(String(text), 64) || 'Continue', color: GOLD, text_color: BG, is_active: true, is_visible: true };
    if (at('7.10')) params.has_shine_effect = false;
    tryCall(() => B.setParams(params));
    if (typeof onClick === 'function') { mainHandler = () => onClick(); tryCall(() => B.onClick(mainHandler)); }
    tryCall(() => B.show());
    return { native: true };
  }

  // ---- back button ---------------------------------------------------------------------------------------------
  let backHandler = null;
  function backButton({ visible = true, onClick = null } = {}) {
    if (!isTelegram || !at('6.1') || !W.BackButton) return { native: false };
    const B = W.BackButton;
    if (backHandler) { tryCall(() => B.offClick(backHandler)); backHandler = null; }
    if (!visible) { tryCall(() => B.hide()); return { native: true }; }
    if (typeof onClick === 'function') { backHandler = () => onClick(); tryCall(() => B.onClick(backHandler)); }
    tryCall(() => B.show());
    return { native: true };
  }

  // ---- links, copy, share --------------------------------------------------------------------------------------
  function openLink(url) {
    if (!isHttpUrl(url)) return false;
    if (isTelegram && at('6.1')) {
      if (isTmeUrl(url) && typeof W.openTelegramLink === 'function') return tryCall(() => (W.openTelegramLink(String(url)), true)) ?? false;
      if (typeof W.openLink === 'function') return tryCall(() => (W.openLink(String(url)), true)) ?? false;
    }
    if (typeof win?.open === 'function') return tryCall(() => (win.open(String(url), '_blank', 'noopener,noreferrer'), true)) ?? false;
    return false;
  }

  async function copy(text) {
    const s = String(text ?? '');
    try { if (nav?.clipboard?.writeText) { await nav.clipboard.writeText(s); return true; } } catch { /* fall through */ }
    try {
      if (!doc?.createElement || !doc.body) return false;
      const ta = doc.createElement('textarea');
      ta.value = s; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      doc.body.appendChild(ta); ta.select();
      const ok = Boolean(doc.execCommand?.('copy'));
      doc.body.removeChild(ta);
      return ok;
    } catch { return false; }
  }

  /** Resolves to how it shared: 'telegram' (share sheet via t.me/share/url), 'native' (navigator.share), 'copied', 'cancelled' or 'failed'. */
  async function share({ text = '', url = '' } = {}) {
    const t = String(text), u = isHttpUrl(url) ? String(url) : '';
    if (isTelegram && at('6.1') && typeof W.openTelegramLink === 'function') {
      if (tryCall(() => (W.openTelegramLink(shareUrl({ text: t, url: u })), true))) return 'telegram';
    }
    if (nav && typeof nav.share === 'function') {
      try { await nav.share(u ? { text: t, url: u } : { text: t }); return 'native'; } catch (e) { if (e?.name === 'AbortError') return 'cancelled'; }
    }
    return (await copy(u ? `${t} ${u}` : t)) ? 'copied' : 'failed';
  }

  function expand() { if (isTelegram) tryCall(() => W.expand()); }

  return {
    isTelegram, firstName, colorScheme, platform, haptic, mainButton, backButton, share, openLink, copy, expand,
    // additions (not in the original contract)
    version: isTelegram && typeof W.version === 'string' ? W.version : null,
    startParam,
    initData: isTelegram && typeof W.initData === 'string' ? W.initData : '', // raw, unverified: only for a server to validate
    insets,
    supports: (v) => at(v),
  };
}
