// The way into the Mini App from @LeewayProBot (agent menu-button). With CREW_MINIAPP_MENU=1 (default off):
//   - at bot start, the chat menu button of every private chat (setChatMenuButton without chat_id: the bot's default)
//     becomes a web_app button "Open Leeway" on CREW_MINIAPP_URL (default https://leeway.icu/app/), instead of the
//     commands list. Idempotent: getChatMenuButton first, and nothing is set when it already is that button.
//   - /start in private chats gets one more row, an inline web_app button "Open Leeway" on the same URL. Groups get
//     nothing: Telegram allows web_app buttons in private chats only (crew/bot.mjs sends group updates to the front door,
//     which this does not touch).
// The URL must be a plain https URL on leeway.icu or a subdomain of it (no port, user, query or hash); anything else is
// refused and the flag has no effect (a warning says why). Every failure is logged and the bot runs on.
// Turn it on only after the Mini App is live at that URL (docs/MINIAPP.md "Launch steps"); before, the button opens a 404.
// Only node built-ins.
import { tr } from '../../../probot/i18n.mjs';

export const DEFAULT_APP_URL = 'https://leeway.icu/app/';
export const MENU_TEXT = 'Open Leeway'; // the menu button has one text for every language (Telegram: 1-64 characters)
const HOST = 'leeway.icu';

/** -> { url, problem }: the normalised Mini App URL, or null with the reason it is refused. */
export function checkAppUrl(raw) {
  const s = raw === undefined || raw === null || raw === '' ? DEFAULT_APP_URL : String(raw).trim();
  let u;
  try { u = new URL(s); } catch { return { url: null, problem: 'CREW_MINIAPP_URL is not a URL' }; }
  if (u.protocol !== 'https:') return { url: null, problem: 'CREW_MINIAPP_URL must be https' };
  if (u.username || u.password || u.port || u.search || u.hash || s.includes('#') || s.includes('?')) return { url: null, problem: 'CREW_MINIAPP_URL must be a plain https URL (no user, port, query or hash)' };
  const host = u.hostname.toLowerCase();
  if (host !== HOST && !host.endsWith(`.${HOST}`)) return { url: null, problem: `CREW_MINIAPP_URL must be on ${HOST}` };
  return { url: u.href, problem: '' };
}

/** The MenuButtonWebApp this service sets, for one URL. */
export const menuButtonOf = (url) => ({ type: 'web_app', text: MENU_TEXT, web_app: { url } });
/** True when Telegram's current default menu button (getChatMenuButton) is already that button. */
export const sameButton = (cur, want) => !!cur && cur.type === want.type && cur.text === want.text && cur.web_app?.url === want.web_app.url;

/**
 * @param {object} o
 * @param {boolean} o.enabled  CREW_MINIAPP_MENU=1
 * @param {string}  [o.appUrl] CREW_MINIAPP_URL (default https://leeway.icu/app/)
 * -> { enabled, url, problem, startButton(lang), withStartButton(buttons, lang), ensure(api, log) }
 */
export function createMiniAppMenu(o = {}) {
  const { url, problem } = checkAppUrl(o.appUrl);
  const enabled = o.enabled === true && !!url;
  /** The /start button in `lang` (private chats only), or null when off. */
  const startButton = (lang = 'en') => (enabled ? { text: tr(lang)('app.launch'), web_app: { url } } : null);
  /** A copy of `buttons` (rows) with the app button as the first row. Unchanged when off. */
  function withStartButton(buttons, lang = 'en') {
    const b = startButton(lang);
    if (!b) return buttons;
    return [[b], ...(Array.isArray(buttons) ? buttons.map((r) => [...r]) : [])];
  }
  /**
   * Sets the default menu button once, at start. Never throws. -> 'off' | 'same' | 'set' | 'failed'
   * `api(method, body)` is the bot's Telegram caller (contest/lib.mjs makeTelegram).
   */
  async function ensure(api, log = () => {}) {
    if (!enabled) return 'off';
    const want = menuButtonOf(url);
    try {
      let cur = null;
      try { cur = await api('getChatMenuButton', {}); } catch (e) { log(`getChatMenuButton failed (${String(e?.message).slice(0, 120)}); setting the menu button anyway`); }
      if (sameButton(cur, want)) { log(`menu button already "${MENU_TEXT}" -> ${url}`); return 'same'; }
      await api('setChatMenuButton', { menu_button: want });
      log(`menu button set: "${MENU_TEXT}" -> ${url} (every private chat)`);
      return 'set';
    } catch (e) {
      log(`setChatMenuButton failed (${String(e?.message).slice(0, 120)}); the menu stays as it was, the bot runs on`);
      return 'failed';
    }
  }
  return Object.freeze({ enabled, url, problem, startButton, withStartButton, ensure });
}

/** createMiniAppMenu from the environment. -> { menu, warning } (warning: why CREW_MINIAPP_MENU=1 is not in effect). */
export function miniAppMenuFromEnv(env = process.env) {
  const on = env.CREW_MINIAPP_MENU === '1';
  const menu = createMiniAppMenu({ enabled: on, appUrl: env.CREW_MINIAPP_URL });
  return { menu, warning: on && !menu.enabled ? `Mini App menu button off: ${menu.problem}` : '' };
}
