// Mini App deep links: Telegram's `startapp` parameter -> a shell route (agent miniapp-home). Pure: no DOM, no globals.
//
// Links look like https://t.me/LeewayProBot/app?startapp=<param>. A <param> is a shell route written with "__" between
// its segments (the shell's own convention: startapp=crew__pass opens #/crew/pass), plus the Owner Console pairing
// string. Only the forms below are accepted, each segment checked; anything else opens home. No form carries private
// data: an alert is an opaque 64-bit ref that the server resolves among your own alerts only (community/crew/lib/
// miniapp/links.mjs builds the bot's links; test/deeplink.test.mjs checks both ends agree).
//
//   home                          home feed
//   home__a__<16 hex>             one Wallet Watch alert                    -> #/home/a/<ref>
//   home__c__<8 hex>              one check from this device's history      -> #/home/c/<ref>
//   home__d__<YYYYMMDD>           one Daily Break day                       -> #/home/d/<YYYYMMDD>
//   home__m__<host, "." as "_">   a merchant: its host, and "Check this merchant"  -> #/home/m/<host>
//   crew | crew__pass | crew__watch | crew__alerts | crew__profiles
//   console | check | daily | play | more | burns | receipts | about | policy | merchants | verify | insights
//                                 (insights: the owner's weekly digest button, server/src/digest.js)
//   console__live-demo            the live demo agent                       -> #/console/live-demo
//   console__pair                 pair this phone (Setup's last step)       -> #/console/pair
//   console__<anything else>      an older Console link (console__approvals)  -> #/console
//   game                          the old Break the Limit link              -> #/play
//   lc2_<196 characters>          an Owner Console pairing string (v2)      -> #/console
//   lc1_<218 characters>          an old v1 pairing string                  -> #/console (which says to update leeway-mcp)
//                                 the console screen reads the string itself from the raw initData; the shell's
//                                 startParam stops at 64

export const PARAM_MAX = 64;
const LC1 = /^(?:lc2_[A-Za-z0-9_-]{196}|lc1_[A-Za-z0-9_-]{218})$/;
const HEX16 = /^[0-9a-f]{16}$/;
const HEX8 = /^[0-9a-f]{8}$/;
const DAY = /^(\d{4})(\d{2})(\d{2})$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PLAIN = ['console', 'check', 'daily', 'play', 'more', 'burns', 'receipts', 'about', 'policy', 'merchants', 'verify', 'insights'];
const OLD = new Map([['game', 'play']]);
const CREW_SUB = ['pass', 'watch', 'alerts', 'profiles'];
const ISLAND_SUB = ['console', 'watch', 'crew', 'ledger', 'daily', 'check']; // screens/island/model.js LIGHTHOUSES
export const FIRST_DAY = '20261224'; // Daily Break #1 (screens/daily/model.js EPOCH_DAY)

/** 'api.example.com' -> 'api_example_com' (a startapp-safe segment), or null for anything that is not a public host. */
export function hostToSeg(host) {
  const h = String(host ?? '').toLowerCase();
  if (h.length > 55 || !validHost(h)) return null;
  return h.split('.').join('_');
}
/** 'api_example_com' -> 'api.example.com', or null. */
export function segToHost(seg) {
  if (typeof seg !== 'string' || seg.length > 55 || !/^[a-z0-9_-]+$/.test(seg)) return null;
  const h = seg.split('_').join('.');
  return validHost(h) ? h : null;
}
function validHost(h) {
  const labels = h.split('.');
  if (labels.length < 2 || labels.length > 8) return false;
  if (!labels.every((l) => LABEL.test(l))) return false;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/.test(tld)) return false; // no IP literals, no single-label or numeric hosts
  return !['localhost', 'local', 'internal', 'lan', 'home', 'corp', 'test', 'invalid', 'example', 'onion'].includes(tld);
}
/** 'YYYYMMDD' -> 'YYYY-MM-DD' for a real calendar day from Daily Break #1 on, or null. */
export function dayOf(seg, now = Date.now()) {
  const m = DAY.exec(String(seg ?? ''));
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== iso) return null;
  if (seg < FIRST_DAY || t > now + 86_400_000) return null;
  return iso;
}

/**
 * One startapp value -> { id, sub } (sub: route segments), or null when it is not a form above.
 * `now` bounds the Daily Break day (no future days).
 */
export function parseStart(param, { now = Date.now() } = {}) {
  if (typeof param !== 'string' || !param) return null;
  if (LC1.test(param)) return { id: 'console', sub: [], pairing: true };
  if (param.length > PARAM_MAX || !/^[A-Za-z0-9_-]+$/.test(param)) return null;
  const parts = param.split('__');
  const [id, ...sub] = parts;
  // the bot's approval links go straight to the Console tab, whatever sub path an older link carried
  // console__live-demo starts the live demo agent (the Console's "Open in Telegram" from a browser)
  // console__pair opens the pairing (Setup's last step, review 18ba F10)
  if (id === 'console') return { id, sub: sub.length === 1 && (sub[0] === 'live-demo' || sub[0] === 'pair') ? [sub[0]] : [] };
  if (OLD.has(id)) return sub.length === 0 ? { id: OLD.get(id), sub: [] } : null;
  if (PLAIN.includes(id)) return sub.length === 0 ? { id, sub: [] } : null;
  if (id === 'island') return sub.length === 1 && ISLAND_SUB.includes(sub[0]) ? { id, sub } : null;
  if (id === 'crew') return sub.length === 0 ? { id, sub: [] } : (sub.length === 1 && CREW_SUB.includes(sub[0]) ? { id, sub } : null);
  if (id !== 'home') return null;
  if (sub.length === 0) return { id, sub: [] };
  if (sub.length !== 2) return null;
  const [k, v] = sub;
  if (k === 'a' && HEX16.test(v)) return { id, sub };
  if (k === 'c' && HEX8.test(v)) return { id, sub };
  if (k === 'd' && dayOf(v, now)) return { id, sub };
  if (k === 'm' && segToHost(v)) return { id, sub };
  return null;
}

/** The start_param inside Telegram's raw initData (signed by Telegram; long enough for a pairing string), or ''. */
export function rawStartParam(initData) {
  try {
    const v = new URLSearchParams(String(initData || '')).get('start_param');
    return typeof v === 'string' && v.length <= 512 ? v : '';
  } catch { return ''; }
}

/**
 * Where a launch should open. -> { id, sub, path } or null when the launch named nothing (then the shell uses the hash
 * or its default screen). A launch parameter that is not one of ours, or names a screen this build lacks, opens home.
 * @param {object} o
 * @param {string} [o.startParam]  core/tg.js startParam (<= 64 characters, already [A-Za-z0-9_-])
 * @param {string} [o.initData]    raw initData: read for a start_param the shell cut off (a pairing string)
 * @param {{has(id): boolean}} [o.registry]
 */
export function resolveStart({ startParam = '', initData = '', registry = null, now = Date.now() } = {}) {
  const raw = startParam || rawStartParam(initData);
  if (!raw) return null;
  const has = (id) => !registry || (typeof registry.has === 'function' && registry.has(id));
  const r = parseStart(raw, { now });
  if (r && has(r.id)) return { id: r.id, sub: r.sub, path: `#/${[r.id, ...r.sub].join('/')}` };
  return has('home') ? { id: 'home', sub: [], path: '#/home' } : null;
}

/** The startapp value of a route (for share links), or null when the route has no link form. */
export function startParamOf(id, sub = []) {
  const p = [id, ...sub].join('__');
  return parseStart(p) ? p : null;
}
