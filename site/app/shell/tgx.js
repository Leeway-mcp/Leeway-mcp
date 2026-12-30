// ctx.tg: the thin Telegram wrapper screens see (CONTRACT.md). Built on core/tg.js's bridge, which already gates every
// WebApp call on the client version and degrades in a plain browser. Pure: the window and the in-page fallbacks are
// injected, so node tests can drive it.
//
// Telegram data here is display-only and unverified (initDataUnsafe). Only `initData` (the raw, signed string) means
// anything, and only to the server: the shell sends it to POST /app-api/auth and nowhere else.

const HEX = /^#[0-9a-f]{6}$/i;
const isTme = (u) => { try { const p = new URL(String(u)); return p.protocol === 'https:' && (p.hostname === 't.me' || p.hostname === 'telegram.me'); } catch { return false; } };
// bidi controls, zero-width characters and other invisibles (stripped from button labels)
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]/g;

export const sanitizeUsername = (raw) => (typeof raw === 'string' && /^[A-Za-z0-9_]{4,32}$/.test(raw) ? raw : '');

/** Telegram's theme, filtered to #rrggbb values (for screens that want to match a light client; the app stays dark). */
export function readTheme(W) {
  const p = W && typeof W.themeParams === 'object' && W.themeParams ? W.themeParams : {};
  const out = {};
  for (const k of ['bg_color', 'text_color', 'hint_color', 'link_color', 'button_color', 'button_text_color', 'secondary_bg_color', 'header_bg_color', 'accent_text_color', 'section_bg_color', 'destructive_text_color']) {
    if (typeof p[k] === 'string' && HEX.test(p[k])) out[k] = p[k].toLowerCase();
  }
  return Object.freeze({ scheme: W?.colorScheme === 'light' ? 'light' : 'dark', params: Object.freeze(out), app: 'dark' });
}

/**
 * The base wrapper. `bridge` = initTelegram() from core/tg.js; `win` = the window (for initDataUnsafe/themeParams);
 * `fallback` = in-page stand-ins outside Telegram: { showMain({ text, onClick, busy }), hideMain() }.
 */
export function createTg({ bridge, win = null, fallback: fb = null }) {
  let fallback = fb;
  const W = bridge?.isTelegram ? win?.Telegram?.WebApp ?? null : null;
  const inTelegram = Boolean(bridge?.isTelegram);
  const realClient = inTelegram && Boolean(bridge.initData) && bridge.platform && bridge.platform !== 'unknown';
  const u = realClient ? W?.initDataUnsafe?.user : null;
  const user = realClient ? Object.freeze({
    // core/tg.js decides the greeting name (review F5: letters, digits, space and . ' - up to 24, else none)
    firstName: typeof bridge.firstName === 'string' ? bridge.firstName : '',
    username: sanitizeUsername(u?.username),
    // display-only and unverified, like the rest: Setup offers it as the chat id (a private chat's id is the user's id)
    id: Number.isSafeInteger(u?.id) && u.id > 0 ? u.id : null,
    languageCode: typeof u?.language_code === 'string' && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(u.language_code) ? u.language_code : '',
  }) : null;
  let readyDone = false;

  // main button: one owner at a time (the active screen)
  let mainOwner = null;
  function setMain(owner, opts) {
    const show = opts && (opts.show ?? opts.visible ?? true);
    if (!opts || !show) {
      if (mainOwner !== owner && owner !== null) return { native: inTelegram };
      mainOwner = null;
      if (inTelegram) bridge.mainButton({ visible: false }); else fallback?.hideMain?.();
      return { native: inTelegram };
    }
    mainOwner = owner;
    const text = String(opts.text ?? '').replace(INVISIBLE, '').trim().slice(0, 64) || 'Continue';
    const onClick = typeof opts.onClick === 'function' ? opts.onClick : null;
    if (inTelegram) return bridge.mainButton({ text, onClick, visible: true });
    fallback?.showMain?.({ text, onClick, busy: Boolean(opts.busy) });
    return { native: false };
  }

  const base = {
    inTelegram,
    initData: inTelegram && typeof bridge.initData === 'string' ? bridge.initData : '',
    user,
    theme: readTheme(W),
    platform: bridge?.platform || 'web',
    version: bridge?.version || null,
    startParam: bridge?.startParam || '',
    ready() { if (readyDone) return; readyDone = true; try { W?.ready?.(); } catch { /* old client */ } },
    haptic: (kind) => bridge?.haptic?.(kind) ?? false,
    /** An http(s) link: Telegram's in-app browser inside Telegram, a new tab outside (window.open). */
    openLink: (url) => bridge?.openLink?.(url) ?? false,
    /** A t.me link: Telegram opens it in place (WebApp.openTelegramLink); outside Telegram a new tab. Other URLs: false. */
    openTelegramLink: (url) => (isTme(url) ? bridge?.openLink?.(url) ?? false : false),
    share: (o) => bridge?.share?.(o),
    copy: (t) => bridge?.copy?.(t),
    supports: (v) => bridge?.supports?.(v) ?? false,
  };

  /**
   * A per-screen facade: mainButton/backButton calls of one screen, released together when it unmounts.
   * `onBack(handler|null)` tells the shell a screen took over (or gave back) the back button.
   */
  function forScreen(owner, { onBack } = {}) {
    let backFn = null, released = false;
    return Object.freeze({
      ...base,
      mainButton(opts = {}) { if (released) return { native: inTelegram }; return setMain(owner, opts); },
      backButton(fn) {
        if (released) return { native: inTelegram };
        backFn = typeof fn === 'function' ? fn : null;
        onBack?.(backFn);
        return { native: inTelegram && Boolean(bridge?.supports?.('6.1')) };
      },
      /** A kept screen is hidden: its buttons go away until it sets them again. */
      pause() {
        if (mainOwner === owner) setMain(owner, null);
        if (backFn) { backFn = null; onBack?.(null); }
      },
      release() {
        if (released) return;
        this.pause(); released = true;
      },
    });
  }

  return {
    ...base, forScreen, bridge,
    setMain: (opts) => setMain('shell', opts),
    /** The shell's in-page main button, used outside Telegram. */
    attachFallback(f) { fallback = f; },
  };
}
