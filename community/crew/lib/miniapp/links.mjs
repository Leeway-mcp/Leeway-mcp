// Mini App deep links from the bot (agent miniapp-home). With CREW_MINIAPP_LINKS=1, the crew bot's alerts and notices
// get one more button, "Open in app", that opens the Mini App on the right screen. The message text never changes.
//
// A link is https://t.me/<bot>/<app>?startapp=<param> (a URL button: it works in any chat, also when forwarded), or,
// with CREW_MINIAPP_BUTTON=web_app, an inline web_app button on <CREW_MINIAPP_URL>#/<route> (private chats only).
// <param> is a Mini App shell route written with "__" between segments (site/app/screens/home/deeplink.js reads it
// back; site/app/screens/home/test/deeplink.test.mjs checks both ends agree):
//
//   home                    the home feed            crew__pass / crew__watch / crew__alerts / crew__profiles
//   home__a__<16 hex>       one Wallet Watch alert   console   check   daily
//
// Nothing private goes into a link: no address, no Telegram id, no alert text. An alert is named by an opaque ref,
// the first 64 bits of HMAC-SHA256(link key, watch id | chain | tx hash | log index). The link key is derived from
// CREW_MINIAPP_SESSION_SECRET and never leaves the service; /app-api/home/alert/<ref> looks the ref up among the
// signed-in member's own alerts only, so a ref is useless to anyone else and says nothing about how many alerts exist.
// Only node built-ins.
import { createHmac } from 'node:crypto';
import { tr } from '../../../probot/i18n.mjs';

/** Telegram's startapp alphabet and length (shell router: segments [A-Za-z0-9_-]{1,64}). */
export const START_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const REF_RE = /^[0-9a-f]{16}$/;
export const PARAMS = Object.freeze({
  home: 'home', crewPass: 'crew__pass', crewWatch: 'crew__watch', crewAlerts: 'crew__alerts', crewProfiles: 'crew__profiles',
  console: 'console', check: 'check', daily: 'daily',
});
const BOT_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const SHORT_RE = /^[A-Za-z0-9_]{3,30}$/;
const KNOWN = new Set(Object.values(PARAMS));

/** The link key (32 bytes) from the Mini App session secret, or null without one. Not the session key itself. */
export const linkKeyOf = (sessionSecret) => (typeof sessionSecret === 'string' && sessionSecret.length >= 32 ? createHmac('sha256', sessionSecret).update('leeway-app-links-v1').digest() : null);

/** The opaque ref of one Wallet Watch alert. Same normalisation as store.recordAlert (lower-case hash, log index -1 for none). */
export function alertRef(key, { watchId, chain, txHash, logIndex = null }) {
  if (!key) return null;
  const li = logIndex === null || logIndex === undefined ? -1 : Number(logIndex);
  const msg = `alert|${Number(watchId)}|${String(chain)}|${String(txHash).toLowerCase()}|${li}`;
  return createHmac('sha256', key).update(msg).digest('hex').slice(0, 16);
}

/** True for a startapp value this service may put into a button: a known screen, or home__a__<ref>. */
export function validParam(p) {
  if (typeof p !== 'string' || !START_RE.test(p)) return false;
  if (KNOWN.has(p)) return true;
  const m = /^home__a__([0-9a-f]{16})$/.exec(p);
  return Boolean(m);
}

/**
 * @param {object} o
 * @param {boolean} o.enabled          CREW_MINIAPP_LINKS=1
 * @param {string}  o.botUsername      without @ (config.json botUsername / CREW_BOT_USERNAME)
 * @param {string}  [o.shortName]      the Mini App's short name in BotFather (default "app"); "" = the bot's Main Mini App
 * @param {'link'|'web_app'} [o.mode]  default link
 * @param {string}  [o.appUrl]         web_app mode: the Mini App URL (default https://leeway.icu/app/)
 * @param {string}  [o.sessionSecret]  CREW_MINIAPP_SESSION_SECRET (alert refs); without it alerts link to the alerts list
 */
export function createAppLinks(o = {}) {
  const bot = String(o.botUsername ?? '').replace(/^@/, '');
  const shortName = o.shortName === undefined || o.shortName === null ? 'app' : String(o.shortName);
  const mode = o.mode === 'web_app' ? 'web_app' : 'link';
  let appUrl = String(o.appUrl || 'https://leeway.icu/app/');
  const problems = [];
  if (!BOT_RE.test(bot)) problems.push('no valid bot username');
  if (shortName && !SHORT_RE.test(shortName)) problems.push('CREW_MINIAPP_SHORT_NAME must be 3-30 characters a-z, 0-9, _');
  try { const u = new URL(appUrl); if (u.protocol !== 'https:' || u.hash || u.search || u.username || u.password) throw new Error('x'); appUrl = u.href; } catch { problems.push('CREW_MINIAPP_URL must be a plain https URL'); }
  const enabled = o.enabled === true && problems.length === 0;
  const key = linkKeyOf(o.sessionSecret);

  const startUrl = (p) => `https://t.me/${bot}${shortName ? `/${shortName}` : ''}?startapp=${p}`;
  const webAppUrl = (p) => `${appUrl}#/${p.split('__').join('/')}`;
  /** One inline button for `param` in `lang`, or null when links are off or the param is not one we build. */
  function button(param, lang = 'en') {
    if (!enabled || !validParam(param)) return null;
    const text = tr(lang)('app.open');
    return mode === 'web_app' ? { text, web_app: { url: webAppUrl(param) } } : { text, url: startUrl(param) };
  }
  /** A copy of `buttons` (rows of buttons) with the app button as the last row. Unchanged when links are off. */
  function withButton(buttons, param, lang = 'en') {
    const b = button(param, lang);
    if (!b) return buttons;
    return [...(Array.isArray(buttons) ? buttons.map((r) => [...r]) : []), [b]];
  }
  /** The param for one alert: its own page when there is a link key, else the alerts list. */
  const alertParam = (a) => { const r = alertRef(key, a); return r ? `home__a__${r}` : PARAMS.crewAlerts; };
  /**
   * Wraps a (chatId, html, buttons?) sender so every message it sends gets the app button for `param`.
   * `langOfChat(chatId)` gives the button's language (default English). Links off: the sender itself is returned.
   */
  function wrapSend(send, param, { langOfChat = () => 'en' } = {}) {
    if (!enabled || typeof send !== 'function' || !validParam(param)) return send;
    return (chatId, html, buttons = null) => {
      let lang = 'en';
      try { lang = langOfChat(chatId) || 'en'; } catch { /* unknown chat: English */ }
      return send(chatId, html, withButton(buttons, param, lang));
    };
  }
  return Object.freeze({ enabled, mode, problems, key, startUrl, webAppUrl, button, withButton, alertParam, wrapSend, refOf: (a) => alertRef(key, a) });
}

/** createAppLinks from the environment. -> { links, warning } (warning: why CREW_MINIAPP_LINKS=1 is not in effect). */
export function appLinksFromEnv(env = process.env, { botUsername, sessionSecret } = {}) {
  const on = env.CREW_MINIAPP_LINKS === '1';
  const links = createAppLinks({
    enabled: on, botUsername, sessionSecret,
    shortName: env.CREW_MINIAPP_SHORT_NAME, mode: env.CREW_MINIAPP_BUTTON, appUrl: env.CREW_MINIAPP_URL,
  });
  const warning = on && !links.enabled ? `Mini App links off: ${links.problems.join('; ')}` : (on && !links.key ? 'Mini App links: no CREW_MINIAPP_SESSION_SECRET, so alerts open the alerts list (not the one alert)' : '');
  return { links, warning };
}
