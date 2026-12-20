// Site-ops claims for check-site-claims.mjs (offline, no network). The privacy page promises
// first-party, opt-in analytics and no third-party trackers; these checks keep the code honest:
//   - every top-level page (and the translated homepages, zh/index.html and ko/index.html) loads js/consent.js, and loads it before js/analytics.js;
//   - every page offers "Cookie settings" ([data-consent-open]) and "Feedback" ([data-feedback]);
//   - no third-party analytics / tracking domain or snippet appears anywhere under site/;
//   - the API base in js/ops-config.js is same-origin (a path, not a URL), and analytics.js
//     sends nowhere else (no absolute URL) and only after a consent check;
//   - feedback.html is in the sitemap;
//   - the retention periods privacy.html promises equal the Leeway Ops constants (community/ops/lib/db.mjs RETENTION,
//     read as text) and the consent cookie lifetime in js/consent.js.
// checkSiteOps() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

// Hosts and snippets of third-party analytics, tag managers, session recorders and ad pixels.
export const TRACKER_PATTERNS = [
  /google-analytics\.com/i, /googletagmanager\.com/i, /\bgtag\s*\(/, /\bga\s*\(\s*['"]create/, /analytics\.google\.com/i,
  /doubleclick\.net/i, /googlesyndication\.com/i, /googleadservices\.com/i,
  /plausible\.io/i, /cloudflareinsights\.com/i, /\bumami\.is\b/i, /analytics\.umami/i, /usefathom\.com/i, /simpleanalytics(?:cdn)?\.com/i,
  /\bmatomo\.(?:cloud|js)\b/i, /piwik\.(?:js|php)/i, /posthog\.com/i, /\bmixpanel\.com/i, /cdn\.segment\.(?:com|io)/i, /api\.segment\.io/i,
  /amplitude\.com/i, /hotjar\.(?:com|io)/i, /clarity\.ms/i, /fullstory\.com/i, /heapanalytics\.com/i, /mc\.yandex\.(?:ru|com)/i,
  /connect\.facebook\.net/i, /\bfbq\s*\(/, /snap\.licdn\.com/i, /static\.ads-twitter\.com/i, /analytics\.tiktok\.com/i,
  /js\.hs-scripts\.com/i, /newrelic\.com/i, /nr-data\.net/i, /sentry-cdn\.com/i, /browser\.sentry-cdn/i, /datadoghq-browser-agent/i,
];

const before = (html, a, b) => {
  const ia = html.search(new RegExp(`<script\\b[^>]*src="[^"]*${a}"`));
  const ib = html.search(new RegExp(`<script\\b[^>]*src="[^"]*${b}"`));
  return { ia, ib };
};

/** RETENTION = Object.freeze({ rawEventsDays: 90, ... }) in community/ops/lib/db.mjs, parsed without importing it. */
export function parseRetention(src) {
  const block = /RETENTION\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(String(src || ''))?.[1];
  if (!block) return null;
  return Object.fromEntries([...block.matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]));
}

/** The privacy page's retention sentences, each tied to the constant it must equal. */
export function retentionClaims(r, cookieDays) {
  return [
    ['raw pageview records', `Raw records are kept for ${r.rawEventsDays} days`],
    ['full IP on a ticket', `full IP address is kept for at most ${r.ticketFullIpDays} days`],
    ['spam tickets', `Spam is deleted after ${r.spamTicketDays} days`],
    ['contact after closing', `Contact details are deleted ${r.closedTicketContactDays} days after the ticket is closed`],
    ['closed tickets', `deleted ${r.closedTicketDays % 365 === 0 ? `${r.closedTicketDays / 365} years` : `${r.closedTicketDays} days`} after closing`],
    ['consent cookie', `lasts ${cookieDays} days`],
  ];
}

export function checkSiteOps({ pages, texts, opsConfig, analytics, sitemap, retentionSrc = null, consent = null }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);

  const names = Object.keys(pages);
  add('site ops: pages found', names.length > 0, `${names.length} page(s)`);
  const noOrder = [], noLinks = [];
  for (const [name, html] of Object.entries(pages)) {
    const { ia, ib } = before(html, 'js/consent\\.js', 'js/analytics\\.js');
    if (ia < 0 || ib < 0 || ia > ib) noOrder.push(`${name}${ia < 0 ? ' (no consent.js)' : ib < 0 ? ' (no analytics.js)' : ' (analytics.js first)'}`);
    if (!/\bdata-consent-open\b/.test(html) || !/\bdata-feedback\b/.test(html)) noLinks.push(name);
  }
  add('every page includes js/consent.js before js/analytics.js', noOrder.length === 0, noOrder.join(', '));
  add('every page has "Cookie settings" and "Feedback" links', noLinks.length === 0, noLinks.join(', '));

  const hits = [];
  for (const [file, text] of Object.entries(texts)) {
    for (const re of TRACKER_PATTERNS) { const m = text.match(re); if (m) hits.push(`${file}: ${m[0]}`); }
  }
  add('no third-party analytics or tracking domains anywhere in site/', hits.length === 0, hits.slice(0, 8).join('; '));

  const base = opsConfig.match(/apiBase:\s*['"]([^'"]*)['"]/)?.[1];
  add('ops-config.js: API base is same-origin (a path)', typeof base === 'string' && /^\/[A-Za-z0-9/_-]*$/.test(base), String(base));
  const urls = analytics.match(/https?:\/\/[^\s'"`)]+/g) || [];
  add('analytics.js: sends to no absolute URL (only the ops-config base)', urls.length === 0 && /apiUrl\(\s*['"]t\/event['"]\s*\)/.test(analytics), urls.join(', '));
  add('analytics.js: checks consent and privacy signals before sending', /getConsent\(\)/.test(analytics) && /\.analytics\b/.test(analytics) && /privacySignal\(\)/.test(analytics));
  add('analytics.js: loads no other script', !/createElement\(\s*['"]script['"]|import\(\s*['"]https?:/.test(analytics));
  add('sitemap.xml lists feedback.html', /<loc>https:\/\/leeway\.icu\/feedback\.html<\/loc>/.test(sitemap));

  if (retentionSrc !== null) {
    const r = parseRetention(retentionSrc);
    const cookieDays = Number(/MAX_AGE_S\s*=\s*(\d+)\s*\*\s*24\s*\*\s*3600/.exec(String(consent || ''))?.[1]);
    add('Leeway Ops RETENTION and the consent cookie lifetime are readable', r && ['rawEventsDays', 'ticketFullIpDays', 'spamTicketDays', 'closedTicketContactDays', 'closedTicketDays'].every((k) => Number.isFinite(r[k])) && Number.isFinite(cookieDays));
    if (r && Number.isFinite(cookieDays)) {
      const privacy = String(pages['privacy.html'] || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
      const missing = retentionClaims(r, cookieDays).filter(([, sentence]) => !privacy.includes(sentence)).map(([what, sentence]) => `${what}: "${sentence}"`);
      add('privacy.html retention periods equal Leeway Ops RETENTION and the consent cookie lifetime', missing.length === 0, missing.join('; '));
    }
  }
  return rows;
}

const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.xml', '.txt', '.svg', '.webmanifest']);

export function readSiteOpsFiles(root) {
  const site = path.join(root, 'site');
  const pages = {};
  for (const f of fs.readdirSync(site)) if (f.endsWith('.html')) pages[f] = fs.readFileSync(path.join(site, f), 'utf8');
  // translated homepages live one level down (docs/i18n.md); they load the same consent and analytics scripts
  for (const f of ['zh/index.html', 'ko/index.html']) if (fs.existsSync(path.join(site, f))) pages[f] = fs.readFileSync(path.join(site, f), 'utf8');
  const texts = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (TEXT_EXT.has(path.extname(e.name).toLowerCase()) && fs.statSync(p).size < 5_000_000) texts[path.relative(site, p).replace(/\\/g, '/')] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(site);
  const read = (p) => fs.readFileSync(path.join(site, p), 'utf8');
  const retentionFile = path.join(root, 'community', 'ops', 'lib', 'db.mjs');
  return { pages, texts, opsConfig: read('js/ops-config.js'), analytics: read('js/analytics.js'), sitemap: read('sitemap.xml'),
    retentionSrc: fs.existsSync(retentionFile) ? fs.readFileSync(retentionFile, 'utf8') : null, consent: read('js/consent.js') };
}
