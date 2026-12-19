// Contract between the site's browser code (site/js/ops-rules.js, used by feedback.js and analytics.js) and Leeway Ops'
// own validation (lib/tickets.mjs, lib/analytics.mjs, lib/db.mjs): the form must not accept what the API refuses (or
// refuse what it accepts), and analytics must send only what the service keeps. Offline, no browser.
// Run: cd community && node ops/test/site-contract.test.mjs   (part of npm run test:ops)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS } from '../lib/db.mjs';
import { SECURITY_NOTICE, SECURITY_RESTRICTED, normalizeContact, parseTicket } from '../lib/tickets.mjs';
import { normalizeScreen, parseEvent, referrerHost } from '../lib/analytics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '../../../site');
// site/ has no package.json: load the browser module as source so this works whatever Node's module detection does.
const load = async (f) => import(`data:text/javascript;base64,${Buffer.from(fs.readFileSync(path.join(SITE, f), 'utf8')).toString('base64')}`);
const rules = await load('js/ops-rules.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const NOW = Date.UTC(2026, 11, 4, 12);
const ticket = (over) => parseTicket({ kind: 'bug', message: 'a long enough message', website: '', ts: NOW, ...over }, NOW);

check('ticket kinds: the form offers exactly the kinds the API accepts', JSON.stringify(rules.TICKET_KINDS) === JSON.stringify(KINDS), `${rules.TICKET_KINDS} vs ${KINDS}`);
const feedback = fs.readFileSync(path.join(SITE, 'js/feedback.js'), 'utf8');
check('feedback.js takes its kinds, limits and contact rule from ops-rules.js', /from '\.\/ops-rules\.js'/.test(feedback) && /TICKET_KINDS/.test(feedback) && /contactOk\(/.test(feedback) && /messageLength\(/.test(feedback));
check('analytics.js takes its referrer rule from ops-rules.js', /referrerFor\(/.test(fs.readFileSync(path.join(SITE, 'js/analytics.js'), 'utf8')));

// contact: same verdict on both sides
const contacts = ['', '   ', 'me@example.com', 'Me.Name+tag@sub.example.co.uk', '@leeway_fan', 'leeway_fan', 't.me/leeway_fan', 'https://t.me/leeway_fan', 'http://t.me/leeway_fan',
  '@abc', 'a,b@example.com', 'user@почта.рф', 'me@example', 'me@exa_mple.com', 'name@example.c', '@1startsdigit', 'https://x.com/leeway', 't.me/', 'some text', 'x'.repeat(70) + '@example.com', '<script>@x.com'];
for (const c of contacts) {
  const server = normalizeContact(c) !== undefined; // null (empty) and a value are both accepted
  check(`contact ${JSON.stringify(c).slice(0, 40)}: form ${rules.contactOk(c) ? 'accepts' : 'refuses'} = API ${server ? 'accepts' : 'refuses'}`, rules.contactOk(c) === server);
}

// message length: counted the way the server counts (code points, control characters stripped, trimmed)
check('message limits match the API (10..4000)', rules.MESSAGE_MIN === 10 && rules.MESSAGE_MAX === 4000);
const messages = ['123456789', '1234567890', '   1234567890   ', '🙂🙂🙂🙂🙂', '🙂'.repeat(10), 'abc\u0001\u0001\u0001\u0001\u0001\u0001\u0001', 'x'.repeat(4000), 'x'.repeat(4001), '🙂'.repeat(4000)];
for (const m of messages) {
  const n = rules.messageLength(m);
  const form = n >= rules.MESSAGE_MIN && n <= rules.MESSAGE_MAX;
  const api = ticket({ message: m }).ok;
  check(`message ${JSON.stringify(m.slice(0, 12))}… (${m.length} UTF-16 units): form ${form ? 'accepts' : 'refuses'} = API ${api ? 'accepts' : 'refuses'}`, form === api, `length ${n}`);
}

// a ticket built exactly as feedback.js builds it is accepted
for (const kind of rules.TICKET_KINDS) {
  const body = { kind, message: 'Something happened on the docs page.', page: '/docs.html', website: '', ts: NOW - 5000, ...(kind === 'review' ? { rating: 4 } : {}), contact: 't.me/leeway_fan' };
  const r = ticket(body);
  check(`a ${kind} ticket as the form sends it is accepted${kind === 'security' ? ' (restricted)' : ''}`, r.ok && !r.honeypot && r.ticket.restricted === (kind === 'security') && r.ticket.contact === '@leeway_fan', r.error);
}

// analytics referrer: the client sends another site's origin only; the service keeps the host; own pages are none
const ORIGIN = 'https://leeway.icu';
const refs = [
  ['https://www.google.com/search?q=leeway', 'https://www.google.com', 'google.com'],
  ['https://x.com/Leewayicu/status/1', 'https://x.com', 'x.com'],
  ['https://leeway.icu/docs.html', '', null],
  ['https://leeway.icu/', '', null],
  ['', '', null],
  ['android-app://com.google.android.gm/', 'android-app://com.google.android.gm', 'com.google.android.gm'],
  ['file:///C:/x.html', '', null],
  ['not a url', '', null],
];
for (const [ref, sent, kept] of refs) {
  const s = rules.referrerFor(ref, ORIGIN);
  check(`referrer ${JSON.stringify(ref).slice(0, 44)} -> sends ${JSON.stringify(s)} -> kept ${JSON.stringify(referrerHost(s))}`, s === sent && referrerHost(s) === kept, `sent ${JSON.stringify(s)} kept ${JSON.stringify(referrerHost(s))}`);
}

// a pageview built like analytics.js builds it is accepted unchanged (path, lang, screen rounded to 10 px)
const ev = parseEvent({ type: 'pageview', path: '/docs.html', ref: rules.referrerFor('https://www.google.com/', ORIGIN), utm_source: 'x', lang: 'en', screen: '1440x900' });
check('a pageview as analytics.js sends it is accepted unchanged', ev.ok && ev.event.path === '/docs.html' && ev.event.ref === 'google.com' && ev.event.lang === 'en' && ev.event.screen === '1440x900' && ev.event.utm_source === 'x', ev.error);
check('screen sizes the client rounds stay as sent', ['390x840', '1920x1080', '2560x1440'].every((s) => normalizeScreen(s) === s));

// the page field: the form sends a path without query string, the API keeps exactly that
for (const p of ['/docs.html', '/docs.html?token=secret', '/docs.html?x=1#install', '/a/b/../c.html', '/%E2%82%AC.html', '//evil.example/x']) {
  const sent = rules.pagePath(p); const kept = ticket({ page: sent }).ticket?.page;
  check(`page ${JSON.stringify(p)}: form sends ${JSON.stringify(sent)} (a site path, no query), API keeps it unchanged`, sent.startsWith('/') && !sent.includes('?') && kept === sent, `kept ${JSON.stringify(kept)}`);
}

// one security-ticket wording everywhere
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8');
const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, ' ');
const feedbackHtml = read('feedback.html'); const privacyHtml = read('privacy.html');
check('security wording: ops-rules.js SECURITY_RESTRICTED equals the service constant', rules.SECURITY_RESTRICTED === SECURITY_RESTRICTED);
check('security wording: the API notice, the form notice, feedback.html and privacy.html all use it', SECURITY_NOTICE.includes(SECURITY_RESTRICTED) && /is \$\{SECURITY_RESTRICTED\}/.test(feedback) && text(feedbackHtml).includes(SECURITY_RESTRICTED) && text(privacyHtml).includes(SECURITY_RESTRICTED));
check('security wording: nothing claims the form "is read by several people"', ![feedback, feedbackHtml, privacyHtml, SECURITY_NOTICE].some((s) => /several people/.test(s)));

// the form: counter, size limit, send time, distinct global 429
check('feedback.js: the counter counts like the service (messageLength), not UTF-16 units', /const syncCount = \(\) => \{\s*const n = messageLength\(msg\.value\)/.test(feedback) && !/msg\.value\.length/.test(feedback));
check('feedback.js: the message field has no 4000-unit maxlength (it stopped at 2000 emoji; 4000 characters are allowed)', !/maxlength="\$\{MAX\}"/.test(feedback) && /maxlength="\$\{MAX \* 2\}"/.test(feedback));
check('feedback.js: ts is the time the ticket is sent', /ts: Date\.now\(\)/.test(feedback) && !/openedAt/.test(feedback));
check('feedback.js: a global 429 has its own message (scope "global")', /data\.scope === 'global'/.test(feedback));

// wording of the banner, the settings and the feedback page
const consentSrc = read('js/consent.js');
const banner = (/id="lwcDesc">([\s\S]*?)<a /.exec(consentSrc) || [])[1] || '';
const analyticsOpt = (/id="lwcAnalytics" \/><span><b>(?:Analytics|\$\{t\('Analytics'(?:, '[^']*')+\)\})<\/b><small>([\s\S]*?)<\/small>/.exec(consentSrc) || [])[1] || '';
check('banner: "pseudonymous, no cookies, no identifiers stored in your browser"', banner.includes('pseudonymous, no cookies, no identifiers stored in your browser'), banner);
check('banner: lists UTM tags and the network lookup', /UTM tags/.test(banner) && /look up your network/.test(banner) && /shortened IP/.test(banner), banner);
check('settings: the analytics option says pseudonymous, no cookies, no identifiers stored in your browser', analyticsOpt.includes('pseudonymous, no cookies, no identifiers stored in your browser'), analyticsOpt);
check('banner, settings and feedback.html never say "anonymous"', !/anonym/i.test(consentSrc) && !/anonym/i.test(feedbackHtml));
// privacy.html states what the service does
const priv = text(privacyHtml);
check('privacy.html: the IP checker covers tickets only, never analytics', /never shown in our IP checker/.test(priv) && /lists only the tickets sent from it, never page-view analytics/.test(priv));
check('privacy.html: the "suspect" flag and the page-path rule', /marked suspect/.test(priv) && /its path only, without any query string/.test(priv));
check('privacy.html: real erasure and backups (7 days, no full IP)', /overwritten in our database file/.test(priv) && /backups never contain full IP addresses/.test(priv) && /within 7 days/.test(priv));
check('privacy.html: analytics described as pseudonymous', /pseudonymous: no cookies and no identifiers stored in your browser/.test(priv));

// docs.js: "/" is not a shortcut while typing or while a dialog is open (behaviour: ops/test/site-browser.test.mjs)
const docsJs = read('js/docs.js');
check('docs.js: the "/" shortcut skips inputs, textareas, selects, contenteditable and open .lw-modal dialogs', /INPUT\|TEXTAREA\|SELECT/.test(docsJs) && /isContentEditable/.test(docsJs) && /\.lw-modal:not\(\[hidden\]\)/.test(docsJs));

console.log(failed ? `\n${failed} site contract check(s) failed` : '\nsite contract: all checks passed');
process.exit(failed ? 1 : 0);
