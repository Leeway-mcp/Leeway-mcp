// Pageview ingest: validate and normalise the site's event body, classify bots. Pure functions (no disk, no network).
//
// Consent: the site sends POST /api/t/event only after the visitor accepted analytics in the cookie banner. This
// service cannot see the banner, so it trusts that contract and stores nothing that identifies a person anyway: no
// full IP (only the /24 or /48 prefix, kept with raw events for 90 days for the IP checker), no cookie, no user id; the
// visitor id is a keyed hash with a salt that changes every UTC day and is never written to disk.

export const MAX_EVENT_BYTES = 2048;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'];

/** UA substrings of crawlers, monitors, previews, headless browsers and HTTP libraries. */
export const BOT_UA_RE = /bot\b|bot\/|crawl|spider|slurp|scrape|fetch(er)?\b|monitor|uptime|pingdom|lighthouse|pagespeed|headless|phantomjs|puppeteer|playwright|selenium|webdriver|preview|embedly|facebookexternalhit|whatsapp|telegrambot|discordbot|slackbot|twitterbot|linkedinbot|skypeuripreview|vkshare|bingpreview|yandex|baidu|petalbot|semrush|ahrefs|mj12|dotbot|bytespider|gptbot|chatgpt|claude|anthropic|perplexity|ccbot|amazonbot|applebot|duckduckbot|curl\/|wget\/|python|httpx|aiohttp|go-http-client|okhttp|java\/|libwww|node-fetch|axios|undici|postman|insomnia/i;

const clean = (v, max) => { if (typeof v !== 'string') return null; const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim(); return s ? s.slice(0, max) : null; };
const utmVal = (v) => { const s = clean(v, 80); return s ? s.toLowerCase().replace(/[^a-z0-9._~@+\- ]/g, '').trim() || null : null; };

/**
 * "/docs.html?utm_source=x&id=7#a" -> { path: "/docs.html", utm: { utm_source: "x" } }. Query strings other than utm_*
 * are dropped (they could carry ids or emails). "/index.html" -> "/". Returns null for anything that is not a site path.
 */
export function normalizePath(raw) {
  let s = clean(raw, 512);
  if (!s) return null;
  if (/^[\\/]{2}/.test(s)) s = '/' + s.replace(/^[\\/]+/, ''); // "//x.html" is a path here, not a protocol-relative URL
  let u;
  try { u = new URL(s, 'https://leeway.icu'); } catch { return null; }
  if (u.origin !== 'https://leeway.icu' && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.origin)) return null;
  let p = u.pathname.replace(/\/{2,}/g, '/');
  try { p = decodeURIComponent(p); } catch { return null; }
  p = p.replace(/[^A-Za-z0-9/._~\-]/g, '');
  p = p.replace(/(^|\/)index\.html$/, '$1');
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 160) p = p.slice(0, 160);
  const utm = {};
  for (const k of UTM_KEYS) { const v = utmVal(u.searchParams.get(k)); if (v) utm[k] = v; }
  return { path: p, utm };
}

/** Referrer host only: "https://www.google.com/search?q=x" -> "google.com"; our own site -> null (internal). */
export function referrerHost(raw, selfHosts = ['leeway.icu']) {
  const s = clean(raw, 1024);
  if (!s) return null;
  let h;
  try { const u = new URL(s); h = u.protocol === 'android-app:' ? u.hostname || u.pathname.replace(/^\/\//, '').split('/')[0] : u.hostname; } catch { return null; }
  h = String(h || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]{1,120}$/.test(h)) return null;
  if (selfHosts.some((x) => h === x || h.endsWith('.' + x))) return null;
  return h;
}

/** "ru-RU" -> "ru". Only a primary language subtag. */
export const normalizeLang = (v) => { const m = /^([a-z]{2,3})(?:[-_][A-Za-z0-9]{1,8})*$/i.exec(clean(v, 35) || ''); return m ? m[1].toLowerCase() : null; };
/** "1920x1080" -> "1920x1080" (bucketed to 10 px so it is not a fingerprint); anything else -> null. */
export function normalizeScreen(v) {
  const m = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(clean(String(v ?? ''), 20) || '');
  if (!m) return null;
  const w = Number(m[1]), h = Number(m[2]);
  if (w > 10000 || h > 10000) return null;
  return `${Math.round(w / 10) * 10}x${Math.round(h / 10) * 10}`;
}

/**
 * Validate the parsed body. -> { ok: true, event } or { ok: false, error }.
 * event: { path, ref, utm_source, utm_medium, utm_campaign, lang, screen }
 */
export function parseEvent(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  if (body.type !== 'pageview') return { ok: false, error: 'type must be "pageview"' };
  const p = normalizePath(body.path);
  if (!p) return { ok: false, error: 'path must be a path on leeway.icu' };
  const ev = { path: p.path, ref: referrerHost(body.ref), lang: normalizeLang(body.lang), screen: normalizeScreen(body.screen) };
  for (const k of UTM_KEYS) ev[k] = utmVal(body[k]) || p.utm[k] || null;
  return { ok: true, event: ev };
}

/**
 * Bot classification. Flagged events are stored (bot share is a dashboard number) but excluded from visitors,
 * pageviews and every top list. Reasons: ua (pattern or empty), datacenter (hosting ASN), tor is NOT a bot,
 * nojs (no Origin header or no screen size: a real browser running the site's script sends both).
 */
export function classifyBot({ ua, geo, origin, screen }) {
  const u = String(ua ?? '');
  if (!u || u.length < 12 || BOT_UA_RE.test(u)) return { bot: true, reason: 'ua' };
  if (geo?.cls === 'datacenter') return { bot: true, reason: 'datacenter' };
  if (!origin || !screen) return { bot: true, reason: 'nojs' };
  return { bot: false, reason: null };
}
