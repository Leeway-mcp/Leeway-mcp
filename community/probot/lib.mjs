// @LeewayProBot public front door: shared constants, formatting and small helpers (community/probot/README.md).
// No network and no clock here, except where a parameter says so.
import { escapeHtml } from '../contest/lib.mjs';
import { redact } from '../announce/lib.mjs';
import { DEAD, TOKEN } from '../burns/snapshot.mjs';

export { escapeHtml as esc, redact };

export const BOT_USERNAME = 'LeewayProBot';
export const EXPLORER = 'https://robinhoodchain.blockscout.com';
export const REPO = 'Leeway-mcp/Leeway-mcp';
export const NPM_PACKAGE = 'leeway-mcp';
export const INSTALL = 'npx -y leeway-mcp@latest';
export const UA = 'leeway-probot (+https://leeway.icu)';

/**
 * Every link the bot sends. Only leeway.icu, the official GitHub repository, npm, the two extension stores, the chain
 * explorer and the official Telegram and X accounts (docs/telegram/BOT.md "Security rules for the bot").
 * The community chat link must equal the one in site/index.html (data-community-chat); a test compares them.
 */
export const LINKS = Object.freeze({
  website: 'https://leeway.icu',
  docs: 'https://leeway.icu/docs.html',
  bounty: 'https://leeway.icu/break-leeway.html',
  burns: 'https://leeway.icu/#burns',
  crew: 'https://leeway.icu/crew.html',
  guard: 'https://leeway.icu/#guard',
  token: 'https://leeway.icu/token.html',
  chat: 'https://t.me/+j7N96cmnZ24yMGQ1',
  channel: 'https://t.me/leewaymcp',
  x: 'https://x.com/Leewayicu',
  github: `https://github.com/${REPO}`,
  report: `https://github.com/${REPO}/security/advisories/new`,
  releases: `https://github.com/${REPO}/releases`,
  npm: `https://www.npmjs.com/package/${NPM_PACKAGE}`,
  chrome: 'https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon',
  firefox: 'https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/',
  tokenOnChain: `${EXPLORER}/token/${TOKEN}`,
  // the Pons LEEWAY/ETH pool (Uniswap v4) on GeckoTerminal: the buy feed's "Chart" link and /ca
  chart: 'https://www.geckoterminal.com/robinhood/pools/0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552',
  dead: `${EXPLORER}/address/${DEAD}`,
});
export const SECURITY_EMAIL = 'security@leeway.icu';

/** The standard safety line, in /start and /faq. */
export const SAFETY = '🔒 Admins will never DM you first. Nobody from Leeway will ever ask for your seed phrase, private key or a payment.';

const group = (d) => String(d).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const commas = group;
/** Whole tokens from a wei string, grouped and rounded down: "29227136025218276370200110" -> "29,227,136". */
export const wholeTokens = (wei) => group((BigInt(wei) / 10n ** 18n).toString());
export const isTxHash = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);
export const shortHash = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "23 Dec 2026" from an ISO time or ms. */
export function fmtDate(t) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
/** "23 Dec 2026, 14:00 UTC". */
export function fmtDateTime(t) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  return `${fmtDate(d)}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}
/** "16:52 UTC" */
export const fmtClock = (t) => { const d = new Date(t); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`; };

/** A friendly duration, the two largest units: "13 days 21 hours", "5 hours 12 minutes", "40 minutes", "less than a minute". */
export function fmtLeft(ms) {
  if (!(ms > 0)) return 'less than a minute';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'less than a minute';
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  const u = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (d) return h ? `${u(d, 'day')} ${u(h, 'hour')}` : u(d, 'day');
  if (h) return mm ? `${u(h, 'hour')} ${u(mm, 'minute')}` : u(h, 'hour');
  return u(mm, 'minute');
}

/** Compares dotted versions ("0.4.1" > "0.1.3"); non-numeric parts count as 0. */
export function versionCmp(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0), pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

/**
 * Cached async read with single flight and a failure back-off. get() -> { value, at, stale } or null.
 * A fresh value is reused for ttlMs. When a read fails, the last good value comes back with stale: true; with no good value
 * yet, null. After a failure the source is not asked again for failMs (callers get the stale value or null at once), so
 * an outage never turns every command into a slow request.
 */
export function cached(read, { ttlMs, failMs = 60_000, now = Date.now, log = () => {}, name = 'source' }) {
  let good = null; let failedAt = -Infinity; let inflight = null;
  const stats = { reads: 0, failures: 0 };
  async function get() {
    const t = now();
    if (good && t - good.at < ttlMs) return { value: good.value, at: good.at, stale: false };
    if (t - failedAt < failMs) return good ? { value: good.value, at: good.at, stale: true } : null;
    if (!inflight) {
      inflight = (async () => { stats.reads++; const v = await read(); good = { value: v, at: now() }; return good; })()
        .finally(() => { inflight = null; });
    }
    try { const g = await inflight; return { value: g.value, at: g.at, stale: false }; } catch (e) {
      stats.failures++; failedAt = now();
      log(`${name} read failed: ${String(e?.message || e).slice(0, 160)}`);
      return good ? { value: good.value, at: good.at, stale: true } : null;
    }
  }
  return { get, stats, reset: () => { good = null; failedAt = -Infinity; } };
}

/** fetch + JSON with a timeout; throws "HTTP <status>" on a non-2xx answer. */
export async function getJson(fetchImpl, url, { headers = {}, timeoutMs = 8000 } = {}) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return r.json();
}

/* ---------- inline keyboards ---------- */

export const url = (text, href) => ({ text, url: href });
export const cb = (text, data) => ({ text, callback_data: data });
export const CALLBACKS = Object.freeze({ burns: 'pb:burns', bounty: 'pb:bounty', crew: 'pb:crew', faq: 'pb:faq', help: 'pb:help' });

/** The /start keyboard: Website · Docs / Break Leeway · Burns / Crew Pass / Community chat · X. */
export const startKeyboard = () => [
  [url('🌐 Website', LINKS.website), url('📚 Docs', LINKS.docs)],
  [cb('🐛 Break Leeway (bounty)', CALLBACKS.bounty), cb('🔥 Burns', CALLBACKS.burns)],
  [cb('⛵ Crew Pass', CALLBACKS.crew)],
  [url('💬 Community chat', LINKS.chat), url('🐦 X', LINKS.x)],
];
