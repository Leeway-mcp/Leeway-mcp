// Site claims, consent/analytics part (offline): every page loads consent.js before analytics.js,
// offers Cookie settings and Feedback, and nothing under site/ references a third-party tracker.
// Also runs the check against the real committed site.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSiteOps, readSiteOpsFiles } from '../scripts/site-claims-ops.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , x]) => `${n}${x ? ` (${x})` : ''}`);

const FOOT = '<footer><a href="feedback.html" data-feedback>Feedback</a><a href="privacy.html#cookies" data-consent-open>Cookie settings</a></footer>';
const GOOD_PAGE = `<html><body>${FOOT}<script type="module" src="js/cursor.js"></script><script type="module" src="js/consent.js"></script><script type="module" src="js/analytics.js"></script></body></html>`;
const OPS = "export const OPS = Object.freeze({ apiBase: '/api' });";
const ANALYTICS = "import { getConsent, onConsent, privacySignal } from './consent.js';\nimport { apiUrl } from './ops-config.js';\nfunction send(){ const c = getConsent(); if (!c.analytics || privacySignal()) return; navigator.sendBeacon(apiUrl('t/event'), '{}'); }";
const SITEMAP = '<urlset><url><loc>https://leeway.icu/feedback.html</loc></url></urlset>';
const base = (over = {}) => ({ pages: { 'index.html': GOOD_PAGE, '404.html': GOOD_PAGE.replace(/js\//g, '/js/') }, texts: { 'index.html': GOOD_PAGE, 'js/analytics.js': ANALYTICS }, opsConfig: OPS, analytics: ANALYTICS, sitemap: SITEMAP, ...over });
const fails = (input, re) => failing(checkSiteOps(input)).some((n) => re.test(n));

// 1. the committed site passes
const real = failing(checkSiteOps(readSiteOpsFiles(root)));
check('committed site passes the site-ops claims check', real.length === 0, real.join('; '));
const files = readSiteOpsFiles(root);
for (const p of ['index.html', 'docs.html', 'token.html', 'treasury.html', 'break-leeway.html', 'bounties.html', 'leaderboard.html', 'metrics.html', 'rewards.html', 'privacy.html', 'sea.html', '404.html', 'feedback.html']) {
  check(`${p} is covered by the check`, p in files.pages);
}
check('the retention check runs against community/ops/lib/db.mjs', files.retentionSrc !== null && checkSiteOps(files).some(([n, ok]) => /retention periods/.test(n) && ok));
const RET = 'export const RETENTION = Object.freeze({\n  rawEventsDays: 90,\n  ticketFullIpDays: 14,\n  spamTicketDays: 30,\n  closedTicketContactDays: 180,\n  closedTicketDays: 730,\n});';
const CONSENT = 'const MAX_AGE_S = 180 * 24 * 3600;';
const PRIV = '<p>Raw records are kept for 90 days.</p><p>Your full IP address is kept for at most 14 days.</p><p>Spam is deleted after 30 days. Contact details are deleted 180 days after the ticket is closed, unless. Closed reports are <b>deleted 2 years after closing</b>.</p><p>It lasts 180 days.</p>';
const withRet = (over = {}) => base({ pages: { 'index.html': GOOD_PAGE, 'privacy.html': GOOD_PAGE + PRIV }, retentionSrc: RET, consent: CONSENT, ...over });
check('retention: a privacy page matching RETENTION passes', failing(checkSiteOps(withRet())).length === 0, failing(checkSiteOps(withRet())).join('; '));
check('retention: raw events kept longer in code than promised fails', fails(withRet({ retentionSrc: RET.replace('rawEventsDays: 90', 'rawEventsDays: 120') }), /retention periods/));
check('retention: full ticket IP kept longer than promised fails', fails(withRet({ retentionSrc: RET.replace('ticketFullIpDays: 14', 'ticketFullIpDays: 30') }), /retention periods/));
check('retention: closed tickets kept 3 years in code fails against "2 years"', fails(withRet({ retentionSrc: RET.replace('closedTicketDays: 730', 'closedTicketDays: 1095') }), /retention periods/));
check('retention: a consent cookie longer than promised fails', fails(withRet({ consent: 'const MAX_AGE_S = 365 * 24 * 3600;' }), /retention periods/));
check('retention: unreadable RETENTION fails', fails(withRet({ retentionSrc: 'nothing here' }), /readable/));
check('privacy.html has the cookies and tickets sections', /id="cookies"/.test(files.pages['privacy.html']) && /id="tickets"/.test(files.pages['privacy.html']));

// 2. a good synthetic site passes
check('a well-formed site passes', failing(checkSiteOps(base())).length === 0, failing(checkSiteOps(base())).join('; '));

// 3. ordering and presence
const swapped = GOOD_PAGE.replace('js/consent.js', 'js/TMP.js').replace('js/analytics.js', 'js/consent.js').replace('js/TMP.js', 'js/analytics.js');
check('analytics.js before consent.js fails', fails(base({ pages: { 'index.html': swapped } }), /consent\.js before/));
check('a page without consent.js fails', fails(base({ pages: { 'index.html': GOOD_PAGE.replace(/<script[^>]*consent\.js"><\/script>/, '') } }), /consent\.js before/));
check('a page without analytics.js fails', fails(base({ pages: { 'docs.html': GOOD_PAGE.replace(/<script[^>]*analytics\.js"><\/script>/, '') } }), /consent\.js before/));
check('a page without the Cookie settings link fails', fails(base({ pages: { 'index.html': GOOD_PAGE.replace(' data-consent-open', '') } }), /Cookie settings/));
check('a page without the Feedback link fails', fails(base({ pages: { 'index.html': GOOD_PAGE.replace(' data-feedback', '') } }), /Cookie settings/));

// 4. third-party trackers anywhere under site/
for (const snippet of [
  '<script async src="https://www.googletagmanager.com/gtag/js?id=G-XXXX"></script>',
  "gtag('config', 'G-XXXX')",
  '<script defer data-domain="leeway.icu" src="https://plausible.io/js/script.js"></script>',
  '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>',
  'fetch("https://www.google-analytics.com/g/collect")',
  "fbq('init', '123')",
  'https://mc.yandex.ru/metrika/tag.js',
  'https://us.i.posthog.com/e/',
  'https://www.clarity.ms/tag/abc',
]) {
  check(`tracker is caught: ${snippet.slice(0, 50)}`, fails(base({ texts: { 'docs.html': `<html>${snippet}</html>` } }), /third-party analytics/));
}
check('a tracker in a nested JS file is caught', fails(base({ texts: { 'js/vendor/x.js': 'load("https://cdn.segment.com/analytics.js")' } }), /third-party analytics/));

// 5. analytics endpoint stays first-party and consent-gated
check('an absolute API base fails', fails(base({ opsConfig: "apiBase: 'https://collector.example.com'" }), /same-origin/));
check('analytics.js posting to an absolute URL fails', fails(base({ analytics: `${ANALYTICS}\nfetch('https://collector.example.com/e')` }), /no absolute URL/));
check('analytics.js without a consent check fails', fails(base({ analytics: "import { apiUrl } from './ops-config.js'; navigator.sendBeacon(apiUrl('t/event'), '{}');" }), /checks consent/));
check('analytics.js injecting a script fails', fails(base({ analytics: `${ANALYTICS}\ndocument.createElement('script')` }), /loads no other script/));
check('feedback.html missing from the sitemap fails', fails(base({ sitemap: '<urlset></urlset>' }), /sitemap/));

console.log(failed ? `\n${failed} site-claims ops check(s) failed` : '\nsite-claims ops: all checks passed');
process.exit(failed ? 1 : 0);
