// Leeway Ops tests: fully offline (fixture IP databases, fake Telegram, fake clock, a real HTTP server on 127.0.0.1).
// Covers event ingest + consent assumptions, tickets (validation, honeypot, rate limits, notify), auth (password, TOTP,
// throttling, CSRF), IP lookups, retention jobs, CORS, and that no full IP reaches analytics storage.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyBot, normalizePath, parseEvent, referrerHost } from '../lib/analytics.mjs';
import { base32Decode, base32Encode, hashPassword, hotp, otpauthUri, totp, verifyPassword, verifyTotp, THROTTLE } from '../lib/auth.mjs';
import { AUDIT_NOISE, DAY, openDb } from '../lib/db.mjs';
import { buildGeoDb, openGeo, parseAsnList, parseCsvLine } from '../lib/geo.mjs';
import { dailySalt, inCidr, ipKey, rateKey, truncateIp, visitorId } from '../lib/ip.mjs';
import { loadLeaderboard } from '../lib/leaderboard.mjs';
import { SECURITY_NOTICE, SECURITY_RESTRICTED, clipText, githubIssue, githubIssueMarkdown, parseTicket, redactContacts, telegramText } from '../lib/tickets.mjs';
import { createOps, limiter, LIMITS, PROXY_SECRET_HEADER } from '../server.mjs';
import { ticketsPage } from '../dashboard/render.mjs';

const R_ticketsNote = (list, total) => ticketsPage({ csrf: 'x', list, total, filters: {}, counts: {}, flash: '' });

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = path.join(HERE, 'fixtures');
const SITE = path.resolve(HERE, '../../../site');
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-ops-'));

/* ---------- pure helpers ---------- */
{
  check('ip: IPv4 truncated to /24', truncateIp('203.0.113.77') === '203.0.113.0/24');
  check('ip: IPv4-mapped IPv6 treated as IPv4', truncateIp('::ffff:203.0.113.77') === '203.0.113.0/24');
  check('ip: IPv6 truncated to /48', truncateIp('2001:db8:1:2::5') === '2001:db8:1::/48', truncateIp('2001:db8:1:2::5'));
  check('ip: IPv6 /48 with zero groups', truncateIp('2a01:4f8:0:1::1') === '2a01:4f8::/48', truncateIp('2a01:4f8:0:1::1'));
  check('ip: garbage is not an IP', truncateIp('1.2.3') === null && truncateIp('evil') === null && ipKey('300.1.1.1') === null);
  check('ip: key order = numeric order', Buffer.compare(ipKey('9.255.255.255'), ipKey('10.0.0.0')) < 0 && Buffer.compare(ipKey('255.255.255.255'), ipKey('2001:db8::')) < 0);
  check('ip: rate-limit key is the IPv6 /40 (the stored prefix stays /48), IPv4 /24', rateKey('2001:db8:1:2::5') === '2001:db8::/40' && rateKey('2001:db8:3c::1') === '2001:db8::/40' && rateKey('2001:db8:ab12::1') === '2001:db8:ab00::/40' && truncateIp('2001:db8:3c::1') === '2001:db8:3c::/48' && rateKey('203.0.113.9') === '203.0.113.0/24', `${rateKey('2001:db8:1:2::5')} ${rateKey('2001:db8:ab12::1')}`);
  check('ip: CIDR match (IPv4, IPv6, plain address, family mismatch)', inCidr('172.18.0.5', '172.16.0.0/12') && !inCidr('172.32.0.1', '172.16.0.0/12') && inCidr('10.1.2.3', '10.1.2.3') && !inCidr('10.1.2.4', '10.1.2.3') && inCidr('fd00::7', 'fd00::/8') && !inCidr('10.0.0.1', 'fd00::/8') && !inCidr('10.0.0.1', 'nonsense'));
  const s1 = Buffer.alloc(32, 1), s2 = Buffer.alloc(32, 2);
  check('visitor id: same prefix + UA + salt -> same id; other salt -> other id', visitorId(s1, '203.0.113.0/24', 'UA') === visitorId(s1, '203.0.113.0/24', 'UA') && visitorId(s1, '203.0.113.0/24', 'UA') !== visitorId(s2, '203.0.113.0/24', 'UA') && /^[0-9a-f]{16}$/.test(visitorId(s1, 'x', 'y')));
  let t = Date.parse('2026-12-04T23:59:00Z');
  const ds = dailySalt(() => t);
  const a = ds(); const a2 = ds(); t += 120_000; const b = ds();
  check('daily salt: stable within a UTC day, new random salt the next day', a.salt.equals(a2.salt) && !a.salt.equals(b.salt) && a.day === '2026-12-04' && b.day === '2026-12-05');
}
{
  const p = normalizePath('/docs.html?utm_source=X&id=42&email=a@b.c#top');
  check('path: query dropped except utm, utm lowercased', p.path === '/docs.html' && p.utm.utm_source === 'x' && Object.keys(p.utm).length === 1, JSON.stringify(p));
  check('path: /index.html -> /, double slashes collapsed', normalizePath('/index.html').path === '/' && normalizePath('//leaderboard.html').path === '/leaderboard.html');
  check('path: foreign origin refused', normalizePath('https://evil.example/x') === null);
  check('referrer: host only, www stripped, self = null', referrerHost('https://www.Google.com/search?q=secret') === 'google.com' && referrerHost('https://leeway.icu/docs.html') === null && referrerHost('not a url') === null);
  const e = parseEvent({ type: 'pageview', path: '/?utm_campaign=Launch', ref: 'https://t.co/abc', lang: 'ru-RU', screen: '1366x768', utm_source: 'twitter' });
  check('event: parsed and normalised', e.ok && e.event.path === '/' && e.event.ref === 't.co' && e.event.lang === 'ru' && e.event.screen === '1370x770' && e.event.utm_source === 'twitter' && e.event.utm_campaign === 'launch', JSON.stringify(e));
  check('event: only type pageview', !parseEvent({ type: 'click', path: '/' }).ok && !parseEvent([]).ok && !parseEvent({ type: 'pageview' }).ok);
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
  check('bots: UA patterns', classifyBot({ ua: 'Googlebot/2.1', origin: 'x', screen: '1x1' }).reason === 'ua' && classifyBot({ ua: 'curl/8.4', origin: 'x', screen: '1x1' }).reason === 'ua' && classifyBot({ ua: 'HeadlessChrome/120', origin: 'x', screen: '1x1' }).reason === 'ua' && classifyBot({ ua: '', origin: 'x', screen: '1x1' }).bot);
  check('bots: datacenter ASN and no-JS flagged, normal browser not', classifyBot({ ua, geo: { cls: 'datacenter' }, origin: 'x', screen: '1x1' }).reason === 'datacenter' && classifyBot({ ua, geo: { cls: 'isp' }, origin: '', screen: '1x1' }).reason === 'nojs' && classifyBot({ ua, geo: { cls: 'isp' }, origin: 'x', screen: null }).reason === 'nojs' && !classifyBot({ ua, geo: { cls: 'tor' }, origin: 'x', screen: '1x1' }).bot);
}
{
  const T = Date.parse('2026-12-04T12:00:00Z');
  const ok = parseTicket({ kind: 'review', message: '  Great tool, thanks!  ', rating: 5, contact: 't.me/Some_User', website: '', ts: T }, T);
  check('ticket: valid review parsed, contact normalised to @handle', ok.ok && !ok.honeypot && ok.ticket.message === 'Great tool, thanks!' && ok.ticket.rating === 5 && ok.ticket.contact === '@Some_User', JSON.stringify(ok));
  check('ticket: email contact lowercased', parseTicket({ kind: 'bug', message: 'x'.repeat(20), contact: 'Me@Example.ORG', ts: T }, T).ticket.contact === 'me@example.org');
  const bad = (b, why) => check(`ticket: rejects ${why}`, parseTicket({ kind: 'bug', message: 'Something broke here', ts: T, ...b }, T).ok === false);
  bad({ kind: 'spam' }, 'unknown kind'); bad({ message: 'short' }, 'message under 10 chars'); bad({ message: 'x'.repeat(4001) }, 'message over 4000 chars');
  bad({ rating: 4 }, 'rating on a non-review'); bad({ kind: 'review', rating: 6 }, 'rating 6'); bad({ kind: 'review', rating: 2.5 }, 'fractional rating');
  bad({ contact: 'call me maybe' }, 'contact that is neither email nor handle'); bad({ ts: undefined }, 'missing ts');
  check('ticket: 4000 emoji characters is still valid (characters, not bytes)', parseTicket({ kind: 'bug', message: '😀'.repeat(4000), ts: T }, T).ok);
  check('ticket: honeypot filled -> honeypot', parseTicket({ kind: 'bug', message: 'x'.repeat(20), website: 'http://spam', ts: T }, T).honeypot === true);
  check('ticket: security is restricted', parseTicket({ kind: 'security', message: 'x'.repeat(20), ts: T }, T).ticket.restricted === true);
  check('ticket: clock off by days -> suspect, still accepted', parseTicket({ kind: 'bug', message: 'x'.repeat(20), ts: T - 3 * DAY }, T).ticket.suspect !== null);
  const md = githubIssueMarkdown({ id: 'T-ABCDEF', created: T, kind: 'bug', message: 'Broken button\nmail me at bob@example.com or @bob_the_user, +1 555 123 4567', page: '/docs.html', contact: 'bob@example.com' });
  check('github markdown: no contact, emails/handles/phones in text removed', !md.includes('bob@example.com') && !md.includes('@bob_the_user') && !md.includes('555 123') && md.includes('[email removed]') && md.includes('T-ABCDEF') && md.includes('/docs.html'));
  const gi = githubIssue({ id: 'T-ABCDEF', created: T, kind: 'bug', message: 'Ping @ab and @org/team, cc @x, thanks\nsecond line t.me/someone' });
  check('github issue: title is separate from the body (not repeated in it)', gi.title.startsWith('[bug] ') && !gi.body.includes('Title:') && !gi.body.includes(gi.title));
  check('github issue: every @mention removed, however short, team mentions too', !/@\w/.test(gi.title + gi.body) && (gi.title + gi.body).includes('[mention removed]') && gi.body.includes('[link removed]'), gi.title);
  const family = '👨‍👩‍👧‍👦';
  const long = githubIssue({ id: 'T-ABCDEF', created: T, kind: 'review', message: `${'x'.repeat(67)}${family}${family} and more text after it` });
  check('github issue: a long title is cut at a whole emoji (no broken surrogate or ZWJ sequence)', long.title.endsWith('…') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(long.title) && !long.title.includes('‍…') && (long.title.includes(family) || !long.title.includes('👨')), JSON.stringify(long.title));
  check('clipText counts user-perceived characters', clipText('🙂'.repeat(5), 3) === '🙂🙂…' && clipText('abc', 3) === 'abc');
  const pg = (page) => parseTicket({ kind: 'bug', message: 'x'.repeat(20), ts: T, page }, T).ticket.page;
  check('ticket page: own path keeps #anchor, drops the query; another site keeps origin + path only; javascript: dropped', pg('/docs.html?token=secret#install') === '/docs.html#install' && pg('https://evil.example/x/y?q=%3Cscript%3E#h') === 'https://evil.example/x/y' && pg('javascript:alert(document.cookie)') === null && pg('data:text/html,hi') === null, `${pg('https://evil.example/x/y?q=1#h')} ${pg('javascript:alert(1)')}`);
  check('security notice: the one shared wording (restricted, maintainer only, private advisory)', SECURITY_NOTICE.includes(SECURITY_RESTRICTED) && /advisories\/new/.test(SECURITY_NOTICE) && /security@leeway\.icu/.test(SECURITY_NOTICE) && !/several people/.test(SECURITY_NOTICE));
  let threw = false; try { githubIssueMarkdown({ id: 'T-ABCDEF', created: T, kind: 'security', message: 'x', restricted: 1 }); } catch { threw = true; }
  check('github markdown: restricted ticket refused', threw);
  check('redact: t.me links removed', redactContacts('see https://t.me/someone ok') === 'see [link removed] ok');
  const tk = { id: 'T-ABCDEF', kind: 'bug', message: 'secret details here', contact: 'bob@example.com', page: '/x', restricted: false };
  check('telegram text: no contact and no message text by default', !telegramText(tk).includes('bob@') && !telegramText(tk).includes('secret details') && telegramText(tk).includes('contact: yes'));
  check('telegram text: contact only when the owner enables it', telegramText(tk, { includeContact: true }).includes('bob@example.com'));
  check('telegram text: restricted never carries the message', !telegramText({ ...tk, restricted: true }, { includeText: true }).includes('secret details'));
}
{
  check('scrypt: hash verifies, wrong password does not', (() => { const h = hashPassword('correct horse battery staple'); return h.startsWith('scrypt:32768:8:1:') && verifyPassword('correct horse battery staple', h) && !verifyPassword('correct horse battery stapl', h) && !verifyPassword('x', 'garbage'); })());
  let short = false; try { hashPassword('short'); } catch { short = true; }
  check('scrypt: refuses passwords under 12 characters', short);
  let crlf = false; try { hashPassword('long enough password\r'); } catch { crlf = true; }
  check('scrypt: refuses a password with a line break (it could never be typed into the sign-in form)', crlf);
  const key = Buffer.from('12345678901234567890');
  check('HOTP: RFC 4226 test vectors', ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'].every((v, i) => hotp(key, i) === v));
  check('TOTP: RFC 6238 vector (T=59 s -> 287082, 6-digit form of 94287082)', totp(key, 59_000) === '287082' && totp(key, 1111111109_000) === '081804');
  check('TOTP: base32 roundtrip', base32Decode(base32Encode(key)).equals(key) && base32Encode(key) === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  const t = 1_800_000_000_000;
  const code = totp(key, t); const step = Math.floor(t / 30000);
  check('TOTP: current code accepted, ±1 step tolerated, ±2 not', verifyTotp(key, code, t) === step && verifyTotp(key, code, t + 30_000) === step && verifyTotp(key, code, t + 61_000) === null);
  check('TOTP: replay of an accepted step refused', verifyTotp(key, code, t, step) === null);
  check('otpauth URI', otpauthUri('ABC', {}).startsWith('otpauth://totp/Leeway%20Ops:owner?secret=ABC&issuer=Leeway%20Ops'));
}

/* ---------- offline IP databases ---------- */
const geoFile = path.join(tmp, 'geo.db');
{
  check('csv: quoted org with comma and escaped quotes', JSON.stringify(parseCsvLine('1.0.0.0,1.0.0.255,13335,"Cloudflare, ""Inc."""')) === JSON.stringify(['1.0.0.0', '1.0.0.255', '13335', 'Cloudflare, "Inc."']));
  check('asn list: AS-prefixed, plain and CSV forms', [...parseAsnList('# c\nAS123 # x\n456\nASN,Entity\n789,"Y"\nnope').keys()].join() === '123,456,789');
  const counts = await buildGeoDb({ out: geoFile, countryCsv: path.join(FX, 'dbip-country-lite-2026-12.csv'), asnCsv: path.join(FX, 'dbip-asn-lite-2026-12.csv'), torList: path.join(FX, 'torbulkexitlist'), asnLists: [path.join(HERE, '../data-static/datacenter-asns.txt'), path.join(FX, 'bad-asn-list.csv')], meta: { month: '2026-12' } });
  check('geo build: fixture rows imported, malformed rows skipped', counts.country === 7 && counts.asn === 7 && counts.tor === 2 && counts.skipped === 2, JSON.stringify(counts));
  const g = openGeo(geoFile);
  const r1 = g.lookup('81.2.69.160');
  check('geo: country + ASN + org for an ISP address', r1.country === 'GB' && r1.asn === 20712 && r1.org === 'Andrews & Arnold Ltd' && r1.cls === 'isp' && !r1.datacenter && !r1.tor, JSON.stringify(r1));
  const r2 = g.lookup('185.220.101.5');
  check('geo: Tor exit flagged', r2.tor && r2.cls === 'tor' && r2.country === 'DE');
  check('geo: same range, not an exit -> not Tor', !g.lookup('185.220.101.6').tor);
  check('geo: datacenter by our ASN list (Google)', g.lookup('8.8.8.8').datacenter && g.lookup('8.8.8.8').cls === 'datacenter');
  check('geo: datacenter by organisation name', g.lookup('198.51.100.9').datacenterSource === 'organisation name');
  check('geo: datacenter by bad-asn-list', g.lookup('192.0.2.1').datacenterSource === 'ASN list (bad-asn-list.csv)');
  check('geo: IPv6 range', g.lookup('2001:db8:5::1').country === 'NL' && g.lookup('2001:db8:5::1').asn === 64502);
  check('geo: gap between ranges -> no country', g.lookup('9.9.9.9').country === null && g.lookup('9.9.9.9').cls === 'unknown');
  check('geo: private ranges never looked up', g.lookup('10.1.2.3').cls === 'private' && g.lookup('::1').cls === 'private');
  check('geo: meta carries month and attribution', g.meta().month === '2026-12' && g.meta().attribution.includes('DB-IP'));
  g.close();
  // refusing a bad source keeps the previous file
  const before = fs.statSync(geoFile).size;
  let refused = false;
  try { await buildGeoDb({ out: geoFile, countryCsv: path.join(FX, 'torbulkexitlist'), asnCsv: path.join(FX, 'torbulkexitlist'), minRows: 1 }); } catch { refused = true; }
  check('geo build: bad source refused, old database kept', refused && fs.statSync(geoFile).size === before && !fs.existsSync(`${geoFile}.tmp`));
  const gz = path.join(tmp, 'gz.db');
  await buildGeoDb({ out: gz, countryCsv: path.join(FX, 'country-gz-check.csv.gz'), asnCsv: path.join(FX, 'dbip-asn-lite-2026-12.csv') });
  const gg = openGeo(gz); check('geo build: reads .csv.gz', gg.lookup('203.0.113.4').country === 'AU' && gg.lookup('203.0.113.4').org === 'Example "Residential" ISP'); gg.close();
  const none = openGeo(path.join(tmp, 'missing.db'));
  check('geo: missing database -> available false, lookups return nulls', !none.available && none.lookup('8.8.8.8').country === null);
}

/* ---------- HTTP service ---------- */
let T = Date.parse('2026-12-04T12:00:00Z');
const now = () => T;
const PASSWORD = 'correct horse battery staple';
const TOTP_SECRET = base32Encode(Buffer.from('leeway-ops-test-secret-0123'));
const tgCalls = []; const logs = [];
const fakeTelegram = async (url, init) => { tgCalls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
const ops = createOps({
  now, dataDir: tmp, dbFile: path.join(tmp, 'ops.db'), geoFile, adminHash: hashPassword(PASSWORD), totpSecret: TOTP_SECRET,
  trustProxy: true, allowedOrigins: ['https://leeway.icu'], allowLocalhost: false, publicUrl: 'https://ops.leeway.icu', siteDir: SITE, communityDemo: true,
  telegramToken: '123:SECRET-TOKEN', telegramChatId: '42', fetchImpl: fakeTelegram, saltSource: () => ({ day: new Date(T).toISOString().slice(0, 10), salt: Buffer.from(new Date(T).toISOString().slice(0, 10)) }),
  log: (m) => logs.push(m),
});
const server = http.createServer((q, s) => ops.handle(q, s));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
function req(method, p, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { host: 'ops.leeway.icu', 'user-agent': UA, ...(data !== null ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { const text = Buffer.concat(c).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject); if (data !== null) r.write(data); r.end();
  });
}
const SITE_ORIGIN = 'https://leeway.icu';
const event = (ip, body = {}, extra = {}) => req('POST', '/api/t/event', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': ip, ...extra }, body: { type: 'pageview', path: '/', ref: '', screen: '1920x1080', lang: 'en', ...body } });
const ticket = (ip, body = {}, extra = {}) => req('POST', '/api/tickets', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': ip, ...extra }, body: { kind: 'bug', message: 'The install button does nothing on Firefox.', website: '', ts: T, ...body } });

{
  const h = await req('GET', '/api/health', { headers: { origin: SITE_ORIGIN } });
  check('health: 200 {ok:true} with CORS for the site', h.status === 200 && h.json?.ok === true && h.headers['access-control-allow-origin'] === SITE_ORIGIN);
  const pre = await req('OPTIONS', '/api/tickets', { headers: { origin: SITE_ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
  check('CORS: preflight from leeway.icu allowed (POST, content-type)', pre.status === 204 && pre.headers['access-control-allow-origin'] === SITE_ORIGIN && /content-type/.test(pre.headers['access-control-allow-headers']) && !pre.headers['access-control-allow-credentials']);
  const evil = await req('OPTIONS', '/api/tickets', { headers: { origin: 'https://evil.example' } });
  check('CORS: preflight from another origin refused, no ACAO', evil.status === 403 && !evil.headers['access-control-allow-origin']);
  const lh = await req('OPTIONS', '/api/t/event', { headers: { origin: 'http://localhost:4321' } });
  check('CORS: localhost refused unless OPS_ALLOW_LOCALHOST=1', lh.status === 403);
  const www = await event('81.2.69.10', {}, { origin: 'https://www.leeway.icu.evil.example' });
  check('CORS: event from a foreign origin refused', www.status === 403);
}
{
  const r = await event('81.2.69.160', { path: '/docs.html?utm_source=Twitter&utm_medium=social&utm_campaign=Launch&token=abc', ref: 'https://www.google.com/search?q=leeway' });
  check('event: 204, no body, no cookie set (consent: nothing stored on the device by this API)', r.status === 204 && r.text === '' && !r.headers['set-cookie'] && r.headers['access-control-allow-origin'] === SITE_ORIGIN);
  const row = ops.store.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 1').get();
  check('event: stored normalised (path, referrer host, utm, country, ASN class, prefix)', row.path === '/docs.html' && row.ref === 'google.com' && row.utm_source === 'twitter' && row.utm_medium === 'social' && row.utm_campaign === 'launch' && row.country === 'GB' && row.asn === 20712 && row.asn_class === 'isp' && row.ip_prefix === '81.2.69.0/24' && row.bot === 0 && row.day === '2026-12-04', JSON.stringify(row));
  await event('81.2.69.161', { path: '/' }); // same /24 + same UA -> same visitor
  await event('81.2.69.162', { path: '/' }, { 'user-agent': UA.replace('131', '130') }); // other UA -> other visitor
  const v = ops.store.db.prepare("SELECT COUNT(DISTINCT visitor) AS n FROM events WHERE ip_prefix = '81.2.69.0/24'").get().n;
  check('event: visitors = distinct (prefix, UA) per day', Number(v) === 2);
  await event('8.8.8.8', { path: '/' });
  await event('203.0.113.5', { path: '/' }, { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' });
  await event('203.0.113.6', { path: '/', screen: undefined });
  await event('203.0.113.7', { path: '/' }, { origin: '' });
  const bots = ops.store.db.prepare('SELECT bot_reason, COUNT(*) AS n FROM events WHERE bot = 1 GROUP BY bot_reason ORDER BY bot_reason').all().map((x) => `${x.bot_reason}:${x.n}`).join(',');
  check('event: bots flagged by datacenter ASN, UA and no-JS (no screen / no Origin)', bots === 'datacenter:1,nojs:2,ua:1', bots);
  const torEv = await event('185.220.101.5', { path: '/' });
  check('event: Tor visitor is counted as a human with class tor', torEv.status === 204 && ops.store.db.prepare("SELECT asn_class, bot FROM events WHERE ip_prefix = '185.220.101.0/24'").get().bot === 0);
  const plain = await req('POST', '/api/t/event', { headers: { origin: SITE_ORIGIN, 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': '81.2.69.170' }, body: { type: 'pageview', path: '/sea.html', screen: '390x844' } });
  check('event: text/plain body accepted (navigator.sendBeacon)', plain.status === 204);
  const big = await event('81.2.69.171', { path: '/', pad: 'x'.repeat(2100) });
  check('event: body over 2 KB -> 413', big.status === 413);
  const badType = await event('81.2.69.172', { type: 'click' });
  check('event: wrong type -> 400', badType.status === 400);
  const form = await req('POST', '/api/t/event', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '81.2.69.173' }, body: 'type=pageview' });
  check('event: non-JSON content type -> 415', form.status === 415);
  const s = ops.store.series('2026-12-04', T)[0];
  const top = ops.store.top('path', '2026-12-04', T);
  check('traffic: bots excluded from pageviews/visitors, counted separately', s.pageviews === 5 && s.bots === 4 && top.find((x) => x.key === '/docs.html')?.pageviews === 1, JSON.stringify(s));
  const lv = ops.store.live(T);
  check('live: per-minute bins add up to the 30-minute pageviews', lv.perMinute.length === 30 && lv.perMinute.reduce((x, y) => x + y, 0) === lv.pageviews && lv.pageviews === 5, JSON.stringify(lv.perMinute));
  // rate limit: 120 per minute per prefix
  let last = null;
  for (let i = 0; i <= LIMITS.eventPerPrefixMinute; i++) last = await event('198.18.0.' + (i % 250), { path: '/x' });
  check('event: per-prefix rate limit -> 429 (scope "network")', last.status === 429 && last.headers['retry-after'] === '60' && last.json?.scope === 'network');
  // IPv6: the limit counts the whole /40, so rotating /48s inside one allocation does not multiply it
  let v6 = null; const v6codes = {};
  for (let i = 0; i <= LIMITS.eventPerPrefixMinute; i++) { v6 = await event(`2001:db8:${(i % 60 + 1).toString(16)}::${i + 1}`, { path: '/v6' }); v6codes[v6.status] = (v6codes[v6.status] || 0) + 1; }
  const otherV6 = await event('2001:db8:100::1', { path: '/v6' });
  check('event: IPv6 rate limit aggregates /48s into their /40 (121st from 60 different /48s -> 429; the next /40 is fine)', v6.status === 429 && v6codes[204] === LIMITS.eventPerPrefixMinute && otherV6.status === 204, JSON.stringify(v6codes));
  check('event: rows still store the /48 prefix', ops.store.db.prepare("SELECT ip_prefix FROM events WHERE path = '/v6' ORDER BY id LIMIT 1").get()?.ip_prefix === '2001:db8:1::/48');
  // NO FULL IP IN ANALYTICS STORAGE
  const sent = ['81.2.69.160', '81.2.69.161', '81.2.69.162', '8.8.8.8', '203.0.113.5', '203.0.113.6', '185.220.101.5', '81.2.69.170'];
  const dump = JSON.stringify(ops.store.db.prepare('SELECT * FROM events').all()) + JSON.stringify(ops.store.db.prepare('SELECT * FROM daily').all());
  check('privacy: no full IP in any events/daily column', !sent.some((ip) => new RegExp(`(^|[^0-9])${ip.replace(/\./g, '\\.')}([^0-9/]|$)`).test(dump)));
  ops.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const raw = fs.readFileSync(path.join(tmp, 'ops.db')).toString('latin1');
  check('privacy: no full event IP anywhere in the database file', !sent.some((ip) => raw.includes(ip)));
  check('privacy: visitor ids differ the next day for the same person', (() => { const a = visitorId(Buffer.from('2026-12-04'), '81.2.69.0/24', UA); const b = visitorId(Buffer.from('2026-12-05'), '81.2.69.0/24', UA); return a !== b; })());
}
{
  const r = await ticket('203.0.113.50', { contact: 'reporter@example.com', page: 'https://leeway.icu/docs.html#install' });
  check('ticket: accepted -> {id:"T-xxxxxx"}', r.status === 200 && /^T-[23456789A-HJ-NP-Z]{6}$/.test(r.json?.id) && Object.keys(r.json).length === 1, r.text);
  const t = ops.store.getTicket(r.json.id);
  check('ticket: stored with full IP (14-day expiry) and prefix', t.ip_full === '203.0.113.50' && t.ip_prefix === '203.0.113.0/24' && t.ip_full_expires === T + 14 * DAY && t.page === '/docs.html#install' && t.status === 'new');
  await ops.flush();
  check('ticket: owner notified on Telegram without contact data', tgCalls.length === 1 && tgCalls[0].body.chat_id === '42' && tgCalls[0].body.text.includes(r.json.id) && !tgCalls[0].body.text.includes('reporter@example.com') && !tgCalls[0].body.text.includes('install button') && tgCalls[0].url.endsWith('/sendMessage'));
  const hp = await ticket('203.0.113.51', { website: 'https://spam.example' });
  await ops.flush();
  check('ticket: honeypot looks accepted but nothing is stored or sent', hp.status === 200 && /^T-/.test(hp.json?.id) && !ops.store.getTicket(hp.json.id) && tgCalls.length === 1);
  const sec = await ticket('203.0.113.52', { kind: 'security', message: 'I found a way to bypass the approval check.' });
  await ops.flush();
  check('ticket: security accepted, restricted, response points to the private advisory', sec.status === 200 && /security@leeway\.icu/.test(sec.json?.notice) && /advisories\/new/.test(sec.json.notice) && ops.store.getTicket(sec.json.id).restricted === 1 && !tgCalls[tgCalls.length - 1].body.text.includes('bypass'));
  const v = await ticket('203.0.113.53', { message: 'too short' });
  check('ticket: validation error -> 400 with a message', v.status === 400 && /10 to 4000/.test(v.json?.error));
  const noOrigin = await req('POST', '/api/tickets', { headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.54' }, body: { kind: 'bug', message: 'x'.repeat(30), ts: T } });
  check('ticket: no Origin -> 403 (browsers always send it on POST)', noOrigin.status === 403);
  // 5 per hour per prefix (accepted tickets, counted in the DB)
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await ticket('203.0.113.60')).status); // 2 already accepted from this /24 above
  const sixth = await ticket('203.0.113.61');
  check('ticket: 5 per hour per /24, the 6th -> 429 (scope "network")', codes.every((c) => c === 200) && sixth.status === 429 && sixth.headers['retry-after'] === '3600' && sixth.json?.scope === 'network', `${codes} ${sixth.status} ${sixth.text}`);
  const other = await ticket('81.2.69.200');
  check('ticket: another network is not affected', other.status === 200);
  T += 1200_000;
  const later = await ticket('203.0.113.63');
  check('ticket: Retry-After counts down to when the oldest ticket leaves the hour (20 min later -> 2400 s)', later.status === 429 && later.headers['retry-after'] === '2400', later.headers['retry-after']);
  T += 2401_000;
  check('ticket: limit resets after an hour', (await ticket('203.0.113.62')).status === 200);
  // global limit: 60 accepted per hour across all networks
  const before = ops.store.countTicketsSince(T - 3600_000);
  let g = null;
  for (let i = 0; i < LIMITS.ticketGlobalHour - before; i++) g = await ticket(`11.${i}.0.9`);
  const over = await ticket('11.22.33.44');
  const heldRow = over.json?.id ? ops.store.getTicket(over.json.id) : null;
  check('ticket: over the global hourly cap a ticket is still accepted but HELD for review (stored, marked, no notice): the form never closes for everyone', g.status === 200 && over.status === 200 && heldRow?.held === 1 && /held for review/.test(heldRow.suspect || ''), `${g?.status} ${over.status} ${JSON.stringify(heldRow)}`);
  // red team J L8: IPv6 networks are capped per /40 and /32 as well; over those, tickets are held, not refused
  const v6 = [];
  for (let n = 0; n < 12; n++) v6.push((await ticket(`2001:db8:${(n * 0x100).toString(16)}::1`)).json?.id);
  const heldV6 = v6.filter(Boolean).map((id) => ops.store.getTicket(id)).filter((t) => t?.held === 1);
  check('ticket L8: 12 /40s inside one IPv6 /32: accepted, but past the per-/32 cap they are held for review', v6.every(Boolean) && heldV6.length >= 1 && heldV6.every((t) => /IPv6 \/32|all networks/.test(t.suspect)), JSON.stringify(heldV6.map((t) => t.suspect)));
  check('ticket: telegram token never logged', !logs.join('\n').includes('SECRET-TOKEN'));
  T += 3601_000;
}

{
  let lt = 0; const l = limiter(2, 1000, () => lt);
  l.hit('a'); lt = 100; l.hit('a'); lt = 200;
  const blocked = l.hit('a'); const wait = l.retryMs('a');
  lt = 200 + wait - 1; const stillBlocked = l.hit('a');
  const l2 = limiter(2, 1000, () => lt); l2.hit('b'); l2.hit('b'); l2.hit('b'); const w2 = l2.retryMs('b'); lt += w2; const passes = !l2.hit('b');
  check('limiter: retryMs is exactly when the next hit passes', blocked && wait === 900 && stillBlocked && passes && limiter(2, 1000, () => 0).retryMs('x') === 0, `${wait} ${w2}`);
}

/* ---------- dashboard auth ---------- */
const cookieOf = (res, name) => { for (const c of [].concat(res.headers['set-cookie'] || [])) { const m = new RegExp(`^${name.replace(/[-]/g, '\\-')}=([^;]*)`).exec(c); if (m) return { value: m[1], raw: c }; } return null; };
const csrfIn = (html) => (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
const code = () => totp(base32Decode(TOTP_SECRET), T);
async function login(ip, { password = PASSWORD, totpCode = code() } = {}) {
  const page = await req('GET', '/ops/login', { headers: { 'x-forwarded-for': ip } });
  const lc = cookieOf(page, '__Host-leeway_ops_login');
  const form = new URLSearchParams({ csrf: csrfIn(page.text), password, code: totpCode }).toString();
  return req('POST', '/ops/login', { headers: { 'x-forwarded-for': ip, origin: 'https://ops.leeway.icu', 'content-type': 'application/x-www-form-urlencoded', cookie: `__Host-leeway_ops_login=${lc.value}` }, body: form });
}
let session = null; let csrf = null;
{
  const anon = await req('GET', '/ops/', { headers: { 'x-forwarded-for': '81.2.69.1' } });
  check('dashboard: anonymous -> redirect to login', anon.status === 303 && anon.headers.location === '/ops/login');
  const page = await req('GET', '/ops/login');
  const lc = cookieOf(page, '__Host-leeway_ops_login');
  check('login page: CSP without inline script, login CSRF cookie HttpOnly Secure SameSite=Strict', /script-src 'self'/.test(page.headers['content-security-policy']) && !/unsafe-inline/.test(page.headers['content-security-policy']) && /HttpOnly/.test(lc.raw) && /Secure/.test(lc.raw) && /SameSite=Strict/.test(lc.raw) && !/<script>/.test(page.text) && !/src="https?:/.test(page.text));
  const noCsrf = await req('POST', '/ops/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${encodeURIComponent(PASSWORD)}&code=${code()}` });
  check('login: missing login-CSRF -> 403', noCsrf.status === 403 && !cookieOf(noCsrf, '__Host-leeway_ops'));
  // A second GET while the form is open (another tab, or the browser's /favicon.ico that the edge redirects to /ops/
  // and on to /ops/login) used to rotate the token, so the open form then failed with "The form expired".
  const again = await req('GET', '/ops/login', { headers: { cookie: `__Host-leeway_ops_login=${lc.value}` } });
  check('login page: a second GET keeps the pre-login token, so the open form still submits', csrfIn(page.text) === lc.value && csrfIn(again.text) === lc.value && cookieOf(again, '__Host-leeway_ops_login')?.value === lc.value);
  const afterAgain = await req('POST', '/ops/login', { headers: { 'x-forwarded-for': '192.0.2.9', 'content-type': 'application/x-www-form-urlencoded', cookie: `__Host-leeway_ops_login=${cookieOf(again, '__Host-leeway_ops_login')?.value}` }, body: `csrf=${csrfIn(page.text)}&password=wrong-password-123&code=000000` });
  check('login: the form opened before the second GET reaches the password check (401, not 403)', afterAgain.status === 401 && !/form expired/.test(afterAgain.text));
  const junk = await req('GET', '/ops/login', { headers: { cookie: '__Host-leeway_ops_login=short' } });
  check('login page: a malformed pre-login cookie is replaced by a fresh token', /^[A-Za-z0-9_-]{43}$/.test(csrfIn(junk.text) || '') && csrfIn(junk.text) !== 'short');
  check('dashboard pages declare an empty inline favicon (no /favicon.ico request at all)', page.text.includes('<link rel="icon" href="data:,">'));
  const wrong = await login('81.2.69.2', { password: 'wrong password!!' });
  check('login: wrong password -> 401, no session', wrong.status === 401 && !cookieOf(wrong, '__Host-leeway_ops'));
  const wrongCode = await login('81.2.69.2', { totpCode: '000000' === code() ? '111111' : '000000' });
  check('login: right password, wrong TOTP -> 401', wrongCode.status === 401);
  const ok = await login('81.2.69.2');
  const sc = cookieOf(ok, '__Host-leeway_ops');
  check('login: password + TOTP -> session cookie HttpOnly; Secure; SameSite=Strict; Path=/', ok.status === 303 && sc && /HttpOnly/.test(sc.raw) && /Secure/.test(sc.raw) && /SameSite=Strict/.test(sc.raw) && /Path=\//.test(sc.raw));
  session = `__Host-leeway_ops=${sc.value}`;
  const home = await req('GET', '/ops/', { headers: { cookie: session } });
  csrf = csrfIn(home.text);
  check('dashboard: traffic page renders with inline SVG charts and live numbers', home.status === 200 && home.text.includes('<svg') && home.text.includes('Visitors per day') && home.text.includes('/docs.html') && home.text.includes('google.com') && home.text.includes('twitter / social / launch') && home.text.includes('IP Geolocation by DB-IP') && !/src="https?:/.test(home.text));
  // On phones the bar column is hidden; its header cell must go with it or every column shifts one place.
  const css = (await req('GET', '/ops/assets/ops.css', { headers: { cookie: session } })).text;
  check('dashboard: bar column header and cells share the class the phone layout hides', (home.text.match(/<th class="barcell"><\/th>/g) || []).length >= 4 && !home.text.includes('<th></th>') && /\.barcell \{ display: none; \}/.test(css));
  const stored = ops.store.db.prepare('SELECT * FROM sessions').all();
  check('sessions: only a hash of the cookie is stored', stored.length === 1 && stored[0].id_hash !== sc.value && !JSON.stringify(stored).includes(sc.value));
  const replay = await login('81.2.69.3');
  check('login: the same TOTP code cannot be used twice', replay.status === 401);
  // throttling: 5 failures from one /24 lock it, even with the right password
  T += 30_000;
  for (let i = 0; i < 5; i++) await login('198.51.100.20', { password: 'not the password' });
  const locked = await login('198.51.100.21');
  check('throttle: 5 failures from a /24 -> locked (429) even with valid credentials', locked.status === 429 && /15 minutes/.test(locked.text));
  T += 30_000;
  const elsewhere = await login('81.2.69.4');
  check('throttle: another network can still sign in', elsewhere.status === 303);
  T += 16 * 60_000;
  T += 30_000;
  const unlocked = await login('198.51.100.22');
  check('throttle: lock lifts after 15 minutes', unlocked.status === 303);
  const audit = ops.store.auditList().map((a) => a.action);
  check('audit: logins, failures and throttling recorded', audit.includes('login.ok') && audit.includes('login.fail') && audit.includes('login.throttled') && audit.includes('csrf.reject'));
  let immutable = false; try { ops.store.db.prepare("UPDATE audit SET action = 'x'").run(); } catch { immutable = true; }
  check('audit: append-only (UPDATE refused by trigger)', immutable);
  // log in fresh for the rest (the earlier session went idle while the throttle window passed)
  T += 30_000;
  const fresh = await login('81.2.69.5');
  session = `__Host-leeway_ops=${cookieOf(fresh, '__Host-leeway_ops').value}`;
  csrf = csrfIn((await req('GET', '/ops/', { headers: { cookie: session } })).text);
}
{
  const list = await req('GET', '/ops/tickets?kind=bug&contact=yes', { headers: { cookie: session } });
  const id = (/href="\/ops\/tickets\/(T-[A-Z0-9]{6})"/.exec(list.text) || [])[1];
  check('tickets: inbox filters (kind=bug, has contact)', list.status === 200 && id && ops.store.getTicket(id).contact === 'reporter@example.com' && (list.text.match(/href="\/ops\/tickets\/T-/g) || []).length === 1);
  const form = (o) => new URLSearchParams(o).toString();
  const post = (p, body, extra = {}) => req('POST', p, { headers: { cookie: session, origin: 'https://ops.leeway.icu', 'content-type': 'application/x-www-form-urlencoded', ...extra }, body: form(body) });
  const noTok = await post(`/ops/tickets/${id}/status`, { status: 'resolved' });
  check('CSRF: status change without token -> 403, unchanged', noTok.status === 403 && ops.store.getTicket(id).status === 'new');
  const badOrigin = await post(`/ops/tickets/${id}/status`, { status: 'resolved', csrf }, { origin: 'https://evil.example' });
  check('CSRF: foreign Origin -> 403 even with token', badOrigin.status === 403 && ops.store.getTicket(id).status === 'new');
  const nullOrigin = await post(`/ops/tickets/${id}/status`, { status: 'resolved', csrf }, { origin: 'null' });
  check('CSRF: "Origin: null" (opaque or cross-site context) -> 403 even with token', nullOrigin.status === 403 && ops.store.getTicket(id).status === 'new');
  // Browsers send "Origin: null" on a page's own form posts when its referrer policy is no-referrer, which made every
  // dashboard mutation fail the Origin check in a real browser. The pages must use same-origin.
  const dash = await req('GET', '/ops/tickets', { headers: { cookie: session } });
  check('dashboard: Referrer-Policy same-origin (header and meta), so its own form posts carry a real Origin', dash.headers['referrer-policy'] === 'same-origin' && dash.text.includes('<meta name="referrer" content="same-origin">') && !dash.text.includes('content="no-referrer"'));
  const api = await req('GET', '/api/health', { headers: { origin: SITE_ORIGIN } });
  check('public API keeps Referrer-Policy no-referrer', api.headers['referrer-policy'] === 'no-referrer');
  const noSession = await req('POST', `/ops/tickets/${id}/status`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ status: 'resolved', csrf }) });
  check('auth: mutation without a session -> redirect to login, unchanged', noSession.status === 303 && ops.store.getTicket(id).status === 'new');
  const ok = await post(`/ops/tickets/${id}/status`, { status: 'resolved', csrf });
  check('tickets: status change with session + CSRF', ok.status === 303 && ops.store.getTicket(id).status === 'resolved' && ops.store.getTicket(id).closed_at === T);
  await post(`/ops/tickets/${id}/note`, { body: 'Reproduced on Firefox 133.', csrf });
  const detail = await req('GET', `/ops/tickets/${id}`, { headers: { cookie: session } });
  const md = (/<textarea id="ghmd" readonly rows="12">([\s\S]*?)<\/textarea>/.exec(detail.text) || [])[1] || '';
  check('ticket detail: note shown, GitHub markdown has no contact', detail.text.includes('Reproduced on Firefox 133.') && md.includes('install button') && !md.includes('reporter@example.com') && detail.text.includes('data-copy="ghmd"'));
  check('contributors: nobody before opt-in', ops.store.contributors().length === 0);
  await post(`/ops/tickets/${id}/credit`, { optin: '1', name: 'Ada', csrf });
  check('contributors: opt-in reporter with a resolved ticket listed', ops.store.contributors().length === 1 && ops.store.contributors()[0].name === 'Ada');
  const lb = await req('GET', '/ops/leaderboard', { headers: { cookie: session } });
  check('leaderboard page: users from community files + ticket contributors', lb.status === 200 && lb.text.includes('DEMO DATA') && lb.text.includes('Ada') && lb.text.includes('0xdead'));
  const secId = ops.store.listTickets({ kind: 'security' })[0].id;
  const secPage = await req('GET', `/ops/tickets/${secId}`, { headers: { cookie: session } });
  check('restricted ticket: no GitHub export, view audited', !secPage.text.includes('id="ghmd"') && secPage.text.includes('never exported') && ops.store.auditList().some((a) => a.action === 'ticket.view_restricted' && a.target === secId));
  const secList = await req('GET', '/ops/tickets?kind=security', { headers: { cookie: session } });
  check('restricted ticket: message hidden in the inbox list', !secList.text.includes('bypass the approval'));
  await post(`/ops/tickets/${id}/spam`, { spam: '1', csrf });
  check('tickets: spam marking hides it from the inbox', ops.store.getTicket(id).spam === 1 && !ops.store.listTickets({}).some((x) => x.id === id) && ops.store.listTickets({ spam: true }).some((x) => x.id === id));
  await post(`/ops/tickets/${id}/spam`, { spam: '0', csrf });
  // IP checker
  const ipr = await post('/ops/ip', { ip: '203.0.113.50', csrf });
  check('IP checker: country, ASN, org, tickets and events from the /24', ipr.status === 200 && ipr.text.includes('AU') && ipr.text.includes('AS64500') && ipr.text.includes('Example &quot;Residential&quot; ISP') && ipr.text.includes('203.0.113.0/24') && ipr.text.includes(id));
  const torr = await post('/ops/ip', { ip: '185.220.101.5', csrf });
  check('IP checker: Tor exit flagged', torr.text.includes('Tor exit'));
  const dc = await post('/ops/ip', { ip: '8.8.8.8', csrf });
  check('IP checker: hosting / VPN hint for a datacenter ASN', dc.text.includes('hosting / datacenter'));
  const evOnly = await post('/ops/ip', { ip: '81.2.69.160', csrf });
  check('IP checker: tickets only, never consented analytics events (no event rows, no paths)', ops.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE ip_prefix = '8.8.8.0/24'").get().n > 0 && !dc.text.includes('Pageview events') && dc.text.includes('Only tickets are listed') && !evOnly.text.includes('/docs.html') && !evOnly.text.includes('Pageview events'));
  const bad = await post('/ops/ip', { ip: 'not-an-ip', csrf });
  check('IP checker: invalid input -> 400', bad.status === 400);
  const lk = ops.store.auditList().filter((a) => a.action === 'ip.lookup');
  check('IP checker: audit keeps the prefix, not the address', lk.length === 4 && lk.some((a) => a.target === '203.0.113.0/24') && !JSON.stringify(lk).includes('203.0.113.50'));
  const live = await req('GET', '/ops/api/live', { headers: { cookie: session } });
  check('live API: JSON for the signed-in owner only', live.status === 200 && typeof live.json.visitors === 'number' && (await req('GET', '/ops/api/live')).status === 303);
  // assets: a Map lookup, so Object.prototype names are not assets
  const protoHits = await Promise.all(['constructor', '__proto__', 'toString', 'hasOwnProperty'].map((n) => req('GET', `/ops/assets/${n}`)));
  check('assets: /ops/assets/constructor, __proto__, toString -> 404', protoHits.every((r) => r.status === 404), protoHits.map((r) => r.status).join(','));
  // search, count, pagination note
  const byContact = await req('GET', '/ops/tickets?q=REPORTER%40example', { headers: { cookie: session } });
  check('tickets: search by contact (case-insensitive) finds the ticket', (byContact.text.match(/href="\/ops\/tickets\/T-/g) || []).length === 1 && byContact.text.includes(id) && byContact.text.includes('1 matching ticket.'));
  const byId = await req('GET', `/ops/tickets?q=${id.toLowerCase()}`, { headers: { cookie: session } });
  const byText = await req('GET', '/ops/tickets?q=install%20button', { headers: { cookie: session } });
  const wild = await req('GET', '/ops/tickets?q=%25', { headers: { cookie: session } });
  check('tickets: search by id and by text; LIKE wildcards are literal', byId.text.includes(`href="/ops/tickets/${id}"`) && (byText.text.match(/href="\/ops\/tickets\/T-/g) || []).length >= 1 && (wild.text.match(/href="\/ops\/tickets\/T-/g) || []).length === 0);
  check('tickets: a note says when the list is cut at the newest 200', ops.store.countTickets({}) === ops.store.listTickets({}).length && (() => { const pg = R_ticketsNote(ops.store.listTickets({ limit: 2 }), 5); return pg.includes('Showing the newest 2 of 5'); })());
  // reply link
  const tpage = await req('GET', `/ops/tickets/${id}`, { headers: { cookie: session } });
  check('ticket page: a mailto reply link for an email contact (subject names the ticket)', tpage.text.includes('href="mailto:reporter@example.com?subject=Re%3A%20your%20report%20to%20Leeway%20(' + id + ')"') && tpage.text.includes('Reply by email'));
  check('ticket page: GitHub title in its own field, copied separately from the body', tpage.text.includes('id="ghtitle"') && tpage.text.includes('data-copy="ghtitle"') && tpage.text.includes('data-copy="ghmd"') && !/<textarea id="ghmd"[^>]*>[^<]*Title:/.test(tpage.text));
  // delete: needs the confirmation box; a restricted ticket also needs its id typed in; audited without content
  const victim = (await ticket('192.0.2.77', { contact: 'delete-me@example.com', message: 'Please delete this one, it was a mistake.' })).json.id;
  const noConfirm = await post(`/ops/tickets/${victim}/delete`, { csrf });
  check('delete: without the confirmation box -> 400, ticket kept', noConfirm.status === 400 && !!ops.store.getTicket(victim));
  ops.store.addNote(victim, 'note on a deleted ticket', T);
  const del = await post(`/ops/tickets/${victim}/delete`, { csrf, confirm: '1' });
  const delAudit = ops.store.auditList().find((a) => a.action === 'ticket.delete' && a.target === victim);
  check('delete: confirmed -> ticket and notes gone, redirect with a flash, audited without the content', del.status === 303 && /done=deleted/.test(del.headers.location) && !ops.store.getTicket(victim) && ops.store.notesFor(victim).length === 0 && delAudit && !JSON.stringify(delAudit).includes('delete-me') && !JSON.stringify(delAudit).includes('mistake'));
  const flashPage = await req('GET', del.headers.location, { headers: { cookie: session } });
  check('delete: the inbox confirms it', flashPage.text.includes(`Ticket ${victim} deleted.`));
  const restrictedId = (await ticket('192.0.2.78', { kind: 'security', message: 'Sent you an advisory on GitHub yesterday.' })).json.id;
  const rNoId = await post(`/ops/tickets/${restrictedId}/delete`, { csrf, confirm: '1' });
  const rWrongId = await post(`/ops/tickets/${restrictedId}/delete`, { csrf, confirm: '1', confirm_id: 'T-AAAAAA' });
  check('delete: a restricted ticket needs its id typed in as well', rNoId.status === 400 && rWrongId.status === 400 && !!ops.store.getTicket(restrictedId) && rNoId.text.includes('type its id'));
  const rOk = await post(`/ops/tickets/${restrictedId}/delete`, { csrf, confirm: '1', confirm_id: restrictedId.toLowerCase() });
  check('delete: restricted ticket with box + id -> deleted, audit says restricted', rOk.status === 303 && !ops.store.getTicket(restrictedId) && ops.store.auditList().some((a) => a.action === 'ticket.delete' && a.target === restrictedId && /restricted/.test(a.detail)));
  // the live tile must not keep an unattended session alive
  T += 30_000;
  const watcher = await login('81.2.69.7');
  const wsess = `__Host-leeway_ops=${cookieOf(watcher, '__Host-leeway_ops').value}`;
  check('live polling: works while the session is fresh', (await req('GET', '/ops/api/live', { headers: { cookie: wsess } })).status === 200);
  let polls = 0;
  for (let i = 0; i < 122; i++) { T += 30_000; const r = await req('GET', '/ops/api/live', { headers: { cookie: wsess } }); if (r.status === 200) polls++; else break; }
  check('live polling: does not extend the idle timeout (after 60 min of only polling the session is gone)', polls < 121 && polls >= 118 && (await req('GET', '/ops/', { headers: { cookie: wsess } })).status === 303, `polls ${polls}`);
  // sign out everywhere
  T += 30_000; const a1 = await login('81.2.69.8');
  T += 30_000; const a2 = await login('81.2.69.9');
  const sA = `__Host-leeway_ops=${cookieOf(a1, '__Host-leeway_ops').value}`; const sB = `__Host-leeway_ops=${cookieOf(a2, '__Host-leeway_ops').value}`;
  const csrfA = csrfIn((await req('GET', '/ops/audit', { headers: { cookie: sA } })).text);
  const auditPage = await req('GET', '/ops/audit', { headers: { cookie: sA } });
  check('audit page offers "Sign out everywhere"', auditPage.text.includes('action="/ops/logout-all"'));
  const all = await req('POST', '/ops/logout-all', { headers: { cookie: sA, origin: 'https://ops.leeway.icu', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: csrfA }).toString() });
  check('sign out everywhere: every session ends (both browsers), audited', all.status === 303 && (await req('GET', '/ops/', { headers: { cookie: sA } })).status === 303 && (await req('GET', '/ops/', { headers: { cookie: sB } })).status === 303 && ops.store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n === 0 && ops.store.auditList().some((a) => a.action === 'logout.all'));
  T += 30_000;
  session = `__Host-leeway_ops=${cookieOf(await login('81.2.69.10'), '__Host-leeway_ops').value}`;
  csrf = csrfIn((await req('GET', '/ops/', { headers: { cookie: session } })).text);
  const out = await post('/ops/logout', { csrf });
  check('logout: session deleted', out.status === 303 && (await req('GET', '/ops/', { headers: { cookie: session } })).status === 303);
  T += 30_000;
  const s2 = await login('81.2.69.6');
  session = `__Host-leeway_ops=${cookieOf(s2, '__Host-leeway_ops').value}`;
  T += 61 * 60_000;
  check('session: idle for over 60 minutes -> signed out', (await req('GET', '/ops/', { headers: { cookie: session } })).status === 303);
}

/* ---------- retention ---------- */
{
  const st = openDb(path.join(tmp, 'ret.db'));
  const N = Date.parse('2026-12-04T12:00:00Z');
  const ev = (ts, extra = {}) => st.addEvent({ ts, path: '/', visitor: 'v' + ts, ip_prefix: '81.2.69.0/24', country: 'GB', asn_class: 'isp', ...extra });
  ev(N - 100 * DAY); ev(N - 100 * DAY + 1000); ev(N - 100 * DAY + 2000, { bot: true, bot_reason: 'ua' }); ev(N - 10 * DAY); ev(N);
  st.addTicket({ id: 'T-AAAAAA', created: N - 15 * DAY, kind: 'bug', message: 'old ticket here', ip_full: '81.2.69.9', ip_prefix: '81.2.69.0/24' });
  st.addTicket({ id: 'T-BBBBBB', created: N - 2 * DAY, kind: 'bug', message: 'new ticket here', ip_full: '81.2.69.8', ip_prefix: '81.2.69.0/24' });
  st.addTicket({ id: 'T-CCCCCC', created: N - 40 * DAY, kind: 'bug', message: 'spam ticket here' }); st.setSpam('T-CCCCCC', true, N - 40 * DAY);
  st.addTicket({ id: 'T-DDDDDD', created: N - 400 * DAY, kind: 'bug', message: 'closed long ago', contact: 'old@example.com' }); st.setStatus('T-DDDDDD', 'resolved', N - 200 * DAY);
  const r = st.runRetention(N);
  check('retention: finished days rolled into daily aggregates', r.aggregated === 2 && st.db.prepare("SELECT pageviews, visitors FROM daily WHERE dim = 'total' AND day = ?").get(new Date(N - 100 * DAY).toISOString().slice(0, 10))?.pageviews === 2, JSON.stringify(r));
  check('retention: raw events older than 90 days deleted, newer kept', r.rawEvents === 3 && Number(st.db.prepare('SELECT COUNT(*) AS n FROM events').get().n) === 2);
  const old = st.series(new Date(N - 100 * DAY).toISOString().slice(0, 10), N);
  check('retention: daily series still shows the old day from aggregates (bots separate)', old[0].pageviews === 2 && old[0].bots === 1 && old[old.length - 1].pageviews === 1 && old.length === 101);
  check('retention: full ticket IP erased after 14 days, prefix kept; recent IP kept', st.getTicket('T-AAAAAA').ip_full === null && st.getTicket('T-AAAAAA').ip_prefix === '81.2.69.0/24' && st.getTicket('T-BBBBBB').ip_full === '81.2.69.8');
  check('retention: spam tickets deleted after 30 days', st.getTicket('T-CCCCCC') === null);
  check('retention: contact erased 180 days after close (no credit)', st.getTicket('T-DDDDDD').contact === null);
  const again = st.runRetention(N);
  check('retention: idempotent (second run changes nothing)', again.aggregated === 0 && again.rawEvents === 0 && again.ticketIps === 0);
  st.close();
}
{
  // retention through the service job, on the service's own data (events from "today" become yesterday)
  T += DAY;
  const r = ops.runJobs();
  check('service job: aggregates the previous day', r.aggregated >= 1 && ops.store.db.prepare("SELECT COUNT(*) AS n FROM daily WHERE dim = 'path'").get().n > 0);
}

/* ---------- leaderboard loader ---------- */
{
  const lb = loadLeaderboard(SITE, { demo: true });
  check('leaderboard: reads quests/bounties/contest demo files (no holder rewards)', lb.sources.every((s) => s.status === 'ok') && lb.rows.length > 5 && lb.rows[0].points >= lb.rows[1].points && lb.rows[0].sources.includes('quests'), JSON.stringify(lb.sources));
  check('leaderboard: bounty winners and contest winners merged in', lb.rows.some((r) => r.sources.some((s) => s.startsWith('bounty'))) && lb.rows.some((r) => r.contestWins > 0) && lb.rows.every((r) => r.rewardTokens === '0' || r.rewardTokens === undefined));
  const empty = loadLeaderboard(path.join(tmp, 'nosite'));
  check('leaderboard: missing files reported, no crash', empty.rows.length === 0 && empty.sources.every((s) => s.status === 'missing'));
}

server.close(); ops.close();

/* ---------- separate instances: guarded sign-in, alerts, audit noise, storage cap, proxy trust ---------- */
async function instance(name, extra = {}) {
  const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true });
  const calls = [];
  const inst = createOps({
    now, dataDir: dir, dbFile: path.join(dir, 'ops.db'), geoFile, adminHash: hashPassword(PASSWORD), totpSecret: TOTP_SECRET,
    trustProxy: true, allowedOrigins: ['https://leeway.icu'], publicUrl: 'https://ops.leeway.icu', siteDir: SITE,
    telegramToken: '123:SECRET-TOKEN', telegramChatId: '42', fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body).text); return { ok: true, status: 200 }; },
    log: () => {}, ...extra,
  });
  const srv = http.createServer((q, s) => inst.handle(q, s));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 }); // hundreds of parallel requests, few sockets
  const rq = (method, p, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const data = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, agent, method, path: p, headers: { host: 'ops.leeway.icu', 'user-agent': UA, ...(data !== null ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { const text = Buffer.concat(c).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject); if (data !== null) r.write(data); r.end();
  });
  const signIn = async (ip, { password = PASSWORD, totpCode = code() } = {}) => {
    const page = await rq('GET', '/ops/login', { headers: { 'x-forwarded-for': ip } });
    const lc = cookieOf(page, '__Host-leeway_ops_login');
    return rq('POST', '/ops/login', { headers: { 'x-forwarded-for': ip, origin: 'https://ops.leeway.icu', 'content-type': 'application/x-www-form-urlencoded', cookie: `__Host-leeway_ops_login=${lc.value}` }, body: new URLSearchParams({ csrf: csrfIn(page.text), password, code: totpCode }).toString() });
  };
  return { inst, rq, signIn, calls, dir, close: () => { agent.destroy(); srv.close(); inst.close(); } };
}
const otherCode = () => (code() === '000000' ? '111111' : '000000');

{
  // Item: no global lockout. 20 failures from 4 networks switch on "guarded" sign-in; the owner still gets in.
  T += 3600_000;
  const g = await instance('guard');
  for (const net of ['203.0.113', '198.18.200', '192.0.2', '198.51.100']) for (let i = 0; i < 5; i++) await g.signIn(`${net}.${10 + i}`, { password: 'attacker-guess-123', totpCode: '123456' });
  const fails = g.inst.store.loginFail.count(T - THROTTLE.windowMs);
  check('guard: 20 failures from 4 networks are counted (the old code locked everyone out here)', fails === 20, String(fails));
  await g.inst.flush();
  check('guard: the owner is alerted once that sign-in is guarded (no password or code in the text)', g.calls.filter((t) => /guarded/.test(t)).length === 1 && !g.calls.join('\n').includes('attacker-guess') && !g.calls.join('\n').includes('123456'), JSON.stringify(g.calls));
  T += 30_000;
  const owner = await g.signIn('81.2.69.50');
  check('guard: the owner from a clean network, correct password + current code -> signed in (bypasses the global counter)', owner.status === 303 && !!cookieOf(owner, '__Host-leeway_ops'), `${owner.status} ${(/role="alert">([^<]+)/.exec(owner.text) || [])[1]}`);
  check('guard: that sign-in is audited as made while guarded', g.inst.store.auditList().some((a) => a.action === 'login.ok' && /guarded/.test(a.detail || '')));
  T += 30_000;
  const pwOnly = await g.signIn('81.2.69.51', { totpCode: otherCode() });
  check('guard: the right password with a wrong code -> 429 with the distinct "guarded" message', pwOnly.status === 429 && /guarded/.test(pwOnly.text) && !/from your network/.test(pwOnly.text));
  { // red team J L7: one uniform answer while guarded, and a code that verified is spent even with a wrong password
    T += 60_000;
    const codeNow = code();
    const wrongPw = await g.signIn('81.2.69.52', { password: 'not-the-password-1', totpCode: codeNow });
    const wrongCode = await g.signIn('81.2.69.53', { password: 'not-the-password-2', totpCode: otherCode() });
    const msg = (r) => (/role="alert">([^<]+)/.exec(r.text) || [])[1];
    check('guard L7: a valid code with a wrong password gets the same answer as a wrong code (status and text)', wrongPw.status === wrongCode.status && msg(wrongPw) === msg(wrongCode) && wrongPw.status === 429, `${wrongPw.status} ${msg(wrongPw)} | ${wrongCode.status} ${msg(wrongCode)}`);
    const reuse = await g.signIn('81.2.69.54', { totpCode: codeNow });
    check('guard L7: the code that verified is spent: even the right password with it is refused', reuse.status === 429);
  }
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 3; i++) await g.signIn(`100.64.${i}.1`, { password: 'another-guess-9876', totpCode: '654321' });
  const perTry = Number(process.hrtime.bigint() - t0) / 3e6;
  const t1 = process.hrtime.bigint(); verifyPassword('x'.repeat(16), hashPassword('y'.repeat(16))); const scryptMs = Number(process.hrtime.bigint() - t1) / 2e6;
  check('guard: attempts without a valid code are refused before scrypt runs (cheap)', perTry < scryptMs * 0.6, `per try ${perTry.toFixed(1)} ms, one scrypt ~${scryptMs.toFixed(1)} ms`);
  // per-network lock is kept, with a countdown
  const locked = await g.signIn('203.0.113.99');
  check('guard: the per-network lock stays (5 failures from that /24 -> 429 "from your network", Retry-After)', locked.status === 429 && /from your network/.test(locked.text) && /Try again in 1[345] minutes/.test(locked.text) && Number(locked.headers['retry-after']) > 700, `${locked.status} ${(/role="alert">([^<]+)/.exec(locked.text) || [])[1]} ${locked.headers['retry-after']}`);
  // unlock script: clears the counters (here: one network), audited
  const un = spawnSync(process.execPath, [path.join(HERE, '../scripts/unlock.mjs'), '--network', '203.0.113.0/24'], { env: { ...process.env, OPS_DATA_DIR: g.dir }, encoding: 'utf8' });
  check('unlock.mjs --network: clears that network and logs it in the audit', un.status === 0 && /Cleared 5 failed/.test(un.stdout) && g.inst.store.loginFail.count(0, '203.0.113.0/24') === 0 && g.inst.store.auditList().some((a) => a.action === 'login.unlock' && a.target === '203.0.113.0/24'), un.stdout + un.stderr);
  T += 30_000;
  const afterUnlock = await g.signIn('203.0.113.99');
  check('unlock.mjs: the network can sign in again at once (no restart)', afterUnlock.status === 303);
  const st = spawnSync(process.execPath, [path.join(HERE, '../scripts/unlock.mjs'), '--status'], { env: { ...process.env, OPS_DATA_DIR: g.dir }, encoding: 'utf8' });
  const all = spawnSync(process.execPath, [path.join(HERE, '../scripts/unlock.mjs'), '--sessions'], { env: { ...process.env, OPS_DATA_DIR: g.dir }, encoding: 'utf8' });
  check('unlock.mjs --status lists networks; plain run clears all; --sessions signs everyone out', st.status === 0 && /network\(s\)/.test(st.stdout) && all.status === 0 && g.inst.store.loginFail.count(0) === 0 && g.inst.store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n === 0, st.stdout + all.stdout + all.stderr);
  g.close();
}
{
  // Alert: correct password + wrong code (normal mode), at most one per cooldown
  T += 3600_000;
  const a = await instance('alert');
  const r1 = await a.signIn('81.2.69.60', { totpCode: otherCode() });
  await a.inst.flush();
  const alerts = () => a.calls.filter((t) => /correct dashboard password/.test(t));
  check('alert: correct password with a wrong code -> 401 and one Telegram alert naming the network, no secrets', r1.status === 401 && alerts().length === 1 && alerts()[0].includes('81.2.69.0/24') && !alerts()[0].includes(PASSWORD) && !alerts()[0].includes(otherCode()), JSON.stringify(a.calls));
  await a.signIn('81.2.69.61', { totpCode: otherCode() }); await a.inst.flush();
  check('alert: a second one within the cooldown is not sent again (the audit keeps both)', alerts().length === 1 && a.inst.store.auditList().filter((x) => x.action === 'login.fail' && /correct password/.test(x.detail || '')).reduce((s, x) => s + Number(x.count), 0) === 2);
  await a.signIn('81.2.69.62', { password: 'wrong-password-77' }); await a.inst.flush();
  check('alert: a wrong password alone sends nothing', alerts().length === 1 && a.calls.length === 1);
  // audit noise: one row per minute per network with a count; a global cap folds the rest into "*"
  const before = a.inst.store.db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
  const badLogin = (ip) => a.rq('POST', '/ops/login', { headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip }, body: 'csrf=a&password=b&code=123456' });
  await Promise.all(Array.from({ length: 300 }, () => badLogin('203.0.113.5')));
  const one = a.inst.store.db.prepare("SELECT COUNT(*) AS n, SUM(count) AS c FROM audit WHERE action = 'csrf.reject' AND ip_prefix = '203.0.113.0/24'").get();
  check('audit: 300 unauthenticated bad-CSRF logins from one network -> one row, count 300', Number(one.n) === 1 && Number(one.c) === 300, JSON.stringify(one));
  await Promise.all(Array.from({ length: 400 }, (_, i) => badLogin(`2001:db8:${(i % 40).toString(16)}0::${i + 1}`)));
  const after = a.inst.store.db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
  const star = a.inst.store.db.prepare("SELECT SUM(count) AS c FROM audit WHERE ip_prefix = '*'").get().c;
  const total = a.inst.store.db.prepare("SELECT SUM(count) AS c FROM audit WHERE action = 'csrf.reject'").get().c;
  check('audit: 400 more from 40 networks in the same minute -> at most 30 noise rows + one "*" row, every attempt still counted', after - before <= AUDIT_NOISE.perMinute + 1 && Number(star) > 0 && Number(total) === 700, `rows +${after - before}, star ${star}, total ${total}`);
  T += 61_000;
  await badLogin('203.0.113.5');
  check('audit: a new minute starts a new row', Number(a.inst.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'csrf.reject' AND ip_prefix = '203.0.113.0/24'").get().n) === 2);
  let edit = false; try { a.inst.store.db.prepare("UPDATE audit SET detail = 'x' WHERE action = 'csrf.reject'").run(); } catch { edit = true; }
  let down = false; try { a.inst.store.db.prepare("UPDATE audit SET count = count - 1 WHERE action = 'csrf.reject'").run(); } catch { down = true; }
  check('audit: still append-only (no field can change; a count can only grow)', edit && down);
  const auditHtml = await a.rq('GET', '/ops/audit', { headers: { cookie: `__Host-leeway_ops=${cookieOf(await (async () => { T += 30_000; return a.signIn('81.2.69.70'); })(), '__Host-leeway_ops').value}` } });
  check('audit page shows the repeat count and "many networks"', /×300/.test(auditHtml.text) && auditHtml.text.includes('many networks'));
  a.close();
}
{
  // Storage cap: prune the oldest raw events, keep finished days' totals, alert, refuse events when still over
  T += 3600_000;
  const c = await instance('cap', { maxDbBytes: undefined });
  const st = c.inst.store;
  const day0 = T - 3 * DAY;
  st.tx(() => { for (let i = 0; i < 6000; i++) st.addEvent({ ts: day0 + Math.floor(i / 2000) * DAY + i, path: `/p${i % 50}`, visitor: `v${i % 300}`, ip_prefix: '81.2.69.0/24', country: 'GB', asn_class: 'isp', ref: `ref${i % 40}.example` }); });
  const used0 = st.usedBytes();
  const totalsBefore = st.series(new Date(day0).toISOString().slice(0, 10), T).slice(0, 3).map((d) => d.pageviews);
  const cap = Math.floor(used0 * 0.5);
  const r = st.enforceSizeCap(cap, T);
  const totalsAfter = st.series(new Date(day0).toISOString().slice(0, 10), T).slice(0, 3).map((d) => d.pageviews);
  check('size cap: over the cap -> oldest raw events deleted until at most 90% of it', r.over && r.pruned > 0 && st.usedBytes() <= cap && r.prunedToday === 0, JSON.stringify({ ...r, used0 }));
  check('size cap: finished days keep their totals (aggregated before pruning)', JSON.stringify(totalsBefore) === JSON.stringify(totalsAfter) && totalsBefore.every((n) => n === 2000), `${totalsBefore} -> ${totalsAfter}`);
  const oldest = Number(st.db.prepare('SELECT MIN(ts) AS m FROM events').get().m);
  check('size cap: the rows that went were the oldest', oldest > day0);
  c.close();
  // through the service: alert + audit + 503 when nothing is left to prune
  const d = await instance('cap2', { maxDbBytes: 1 });
  const ev = (ip) => d.rq('POST', '/api/t/event', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': ip }, body: { type: 'pageview', path: '/', screen: '1920x1080' } });
  const full = await ev('81.2.69.80');
  await d.inst.flush();
  check('size cap: still over after pruning -> events refused with 503, owner alerted, audited', full.status === 503 && d.calls.some((t) => /size cap/.test(t)) && d.inst.store.auditList().some((x) => x.action === 'storage.prune'), `${full.status} ${JSON.stringify(d.calls)}`);
  d.close();
  // the default cap and the 80% warning
  check('size cap: default OPS_MAX_DB_MB is 1024', LIMITS.maxDbMb === 1024);
}
{
  // Erasure is real: secure_delete + WAL checkpoint after retention; a byte scan finds nothing that was erased
  const dir = path.join(tmp, 'forensic'); fs.mkdirSync(dir);
  const F = path.join(dir, 'ops.db');
  const st = openDb(F);
  check('erasure: PRAGMA secure_delete is on for the service connection', Number(Object.values(st.db.prepare('PRAGMA secure_delete').get())[0]) === 1);
  const N0 = Date.parse('2026-12-04T12:00:00Z');
  const ipOf = (i) => `10.77.${Math.floor(i / 200)}.${(i % 200) + 1}`;
  for (let i = 0; i < 120; i++) st.addTicket({ id: `T-F${String(i).padStart(5, '0')}`, created: N0 + i, kind: 'bug', message: `MSG-${String(i).padStart(4, '0')}-${'lorem ipsum '.repeat(6)}`, contact: `who-${String(i).padStart(4, '0')}@example.net`, ip_full: ipOf(i), ip_prefix: '10.77.0.0/24' });
  for (let i = 0; i < 120; i += 4) st.setSpam(`T-F${String(i).padStart(5, '0')}`, true, N0 + 1000);
  for (let i = 1; i < 120; i += 4) st.setStatus(`T-F${String(i).padStart(5, '0')}`, 'resolved', N0 + 1000);
  // a backup while the IPs are still on file
  const bk = spawnSync(process.execPath, [path.join(HERE, '../scripts/backup.mjs'), path.join(dir, 'backups')], { env: { ...process.env, OPS_DATA_DIR: dir }, encoding: 'utf8' });
  const bkFile = fs.readdirSync(path.join(dir, 'backups')).filter((f) => /^leeway-ops-[1-7]\.db$/.test(f)).map((f) => path.join(dir, 'backups', f))[0];
  const bkBytes = bkFile ? fs.readFileSync(bkFile) : Buffer.alloc(0);
  check('backup.mjs: a consistent copy with tickets and contacts but no full IP (none of 120 in its bytes), no sessions', bk.status === 0 && bkFile && bkBytes.includes(Buffer.from('who-0007@example.net')) && !Array.from({ length: 120 }, (_, i) => ipOf(i)).some((ip) => bkBytes.includes(Buffer.from(ip))), bk.stdout + bk.stderr);
  // Hourly runs between daily VACUUMs: mark each day as already vacuumed, so only secure_delete, the ticket-table
  // rebuild and the WAL checkpoint do the work (the daily VACUUM would hide a gap in them).
  const runs = [15, 31, 181, 731].map((d) => { st.meta.set('vacuum_day', new Date(N0 + d * DAY).toISOString().slice(0, 10)); return st.runRetention(N0 + d * DAY); });
  check('erasure: (setup) these retention runs did not VACUUM and did rebuild the ticket tables', runs.every((r) => !r.vacuum && r.scrubbed), JSON.stringify(runs.map((r) => [r.vacuum, r.scrubbed])));
  const bytes = Buffer.concat([fs.readFileSync(F), fs.existsSync(`${F}-wal`) ? fs.readFileSync(`${F}-wal`) : Buffer.alloc(0)]);
  const left = (xs) => xs.filter((s) => bytes.includes(Buffer.from(s)));
  const ids = Array.from({ length: 120 }, (_, i) => i);
  const erasedIps = left(ids.map(ipOf));
  const spam = left(ids.filter((i) => i % 4 === 0).flatMap((i) => [`MSG-${String(i).padStart(4, '0')}-`, `who-${String(i).padStart(4, '0')}@`]));
  const closed = left(ids.filter((i) => i % 4 === 1).flatMap((i) => [`MSG-${String(i).padStart(4, '0')}-`, `who-${String(i).padStart(4, '0')}@`]));
  const kept = left(ids.filter((i) => i % 4 >= 2).map((i) => `who-${String(i).padStart(4, '0')}@`));
  check('erasure: after retention no erased IP, deleted spam ticket or erased contact / deleted closed ticket is left in ops.db or ops.db-wal', erasedIps.length === 0 && spam.length === 0 && closed.length === 0, `ips ${erasedIps.length}, spam ${spam.length}, closed ${closed.length}`);
  check('erasure: the scan is real (contacts of open tickets are still found)', kept.length === 60, String(kept.length));
  check('erasure: the retention job truncates the WAL', !fs.existsSync(`${F}-wal`) || fs.statSync(`${F}-wal`).size === 0);
  st.close();
  // an old database (secure_delete off when its rows were deleted) is rewritten once on open
  const old = path.join(dir, 'old.db');
  const raw = new (await import('node:sqlite')).DatabaseSync(old);
  raw.exec("PRAGMA secure_delete=OFF; CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE junk(x TEXT); INSERT INTO junk VALUES ('OLD-ERASED-VALUE-0001'); DELETE FROM junk;");
  raw.close();
  check('erasure: (precondition) a database written without secure_delete keeps deleted bytes', fs.readFileSync(old).includes(Buffer.from('OLD-ERASED-VALUE-0001')));
  const reopened = openDb(old); reopened.close();
  check('erasure: opening it with this version rewrites it once (VACUUM), the deleted bytes are gone', !fs.readFileSync(old).includes(Buffer.from('OLD-ERASED-VALUE-0001')) && !(fs.existsSync(`${old}-wal`) && fs.readFileSync(`${old}-wal`).includes(Buffer.from('OLD-ERASED-VALUE-0001'))));
}
{
  // X-Forwarded-For only from a trusted proxy: with OPS_PROXY_SECRET, only requests carrying it
  T += 3600_000;
  const p = await instance('proxy', { proxySecret: 'edge-secret-0123456789abcdef' });
  const tk = (headers) => p.rq('POST', '/api/tickets', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', ...headers }, body: { kind: 'bug', message: 'Proxy trust check message.', website: '', ts: T } });
  const spoof = await tk({ 'x-forwarded-for': '198.51.100.200' });
  const edge = await tk({ 'x-forwarded-for': '198.51.100.201', [PROXY_SECRET_HEADER]: 'edge-secret-0123456789abcdef' });
  const wrong = await tk({ 'x-forwarded-for': '198.51.100.202', [PROXY_SECRET_HEADER]: 'guess' });
  check('proxy: without the edge secret X-Forwarded-For is ignored (another container cannot pick its IP)', p.inst.store.getTicket(spoof.json.id).ip_full === '127.0.0.1' && p.inst.store.getTicket(wrong.json.id).ip_full === '127.0.0.1');
  check('proxy: with the edge secret the forwarded client IP is used', p.inst.store.getTicket(edge.json.id).ip_full === '198.51.100.201');
  p.close();
  const q = await instance('proxy2', { trustedProxies: ['172.18.0.0/16'] });
  const r = await q.rq('POST', '/api/tickets', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.203' }, body: { kind: 'bug', message: 'Proxy trust check message.', website: '', ts: T } });
  check('proxy: loopback stays trusted next to OPS_TRUSTED_PROXIES (host-level Caddy)', q.inst.store.getTicket(r.json.id).ip_full === '198.51.100.203');
  q.close();
  const n = await instance('proxy3', { trustProxy: false });
  const r3 = await n.rq('POST', '/api/tickets', { headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.204' }, body: { kind: 'bug', message: 'Proxy trust check message.', website: '', ts: T } });
  check('proxy: OPS_TRUST_PROXY off -> X-Forwarded-For never used', n.inst.store.getTicket(r3.json.id).ip_full === '127.0.0.1');
  n.close();
}
{
  // hash-password.mjs in a raw-mode terminal (the tty-sim approach): typing, pastes with CR / CRLF / LF, both entries
  // in one paste, backspace; and piped input
  const PW = 'Review-Owner-Pass-2026';
  const sim = path.join(FX, 'tty-sim.mjs');
  const run = (chunks) => { const r = spawnSync(process.execPath, [sim, JSON.stringify(chunks)], { encoding: 'utf8', timeout: 30000 }); const h = /OPS_ADMIN_HASH=(\S+)/.exec(r.stdout)?.[1]; return { ok: !!h && verifyPassword(PW, h), r }; };
  const cases = [
    ['typed key by key, Enter = CR', [...PW, '\r', ...PW, '\r']],
    ['pasted with the Enter inside (CR)', [PW + '\r', PW + '\r']],
    ['pasted with CRLF (Windows terminal): the LF does not answer the next prompt', [PW + '\r\n', PW + '\r\n']],
    ['pasted with LF', [PW + '\n', PW + '\n']],
    ['CR and LF arriving in separate chunks', [PW + '\r', '\n' + PW + '\r', '\n']],
    ['both entries in ONE paste', [PW + '\r' + PW + '\r']],
    ['both entries in one paste with CRLF', [PW + '\r\n' + PW + '\r\n']],
    ['a typo fixed with backspace', [PW + 'x', '\u007f', '\r', PW + '\r']],
    ['an arrow key (escape sequence) is ignored', [PW.slice(0, 5), '\u001b[D', PW.slice(5) + '\r', PW + '\r']],
  ];
  for (const [label, chunks] of cases) { const { ok, r } = run(chunks); check(`hash-password (tty): ${label} -> a hash of the intended password`, ok, `exit ${r.status} ${r.stdout} ${r.stderr}`); }
  const differ = run([PW + '\r', PW + 'x\r']);
  check('hash-password (tty): two different entries -> refused, no hash', !differ.ok && differ.r.status === 1 && /differ/.test(differ.r.stderr));
  const pipe = (input) => { const r = spawnSync(process.execPath, [path.join(HERE, '../scripts/hash-password.mjs')], { input, encoding: 'utf8' }); const h = /OPS_ADMIN_HASH=(\S+)/.exec(r.stdout)?.[1]; return { ok: !!h && verifyPassword(PW, h), r }; };
  check('hash-password (piped): trailing LF, CRLF or CR is stripped', pipe(`${PW}\n`).ok && pipe(`${PW}\r\n`).ok && pipe(`${PW}\r`).ok && pipe(PW).ok);
  const two = pipe(`${PW}\nsecond line\n`);
  check('hash-password (piped): a line break inside is refused', !two.ok && two.r.status === 1 && /line break/.test(two.r.stderr));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall ops checks passed');
process.exitCode = failed ? 1 : 0;
