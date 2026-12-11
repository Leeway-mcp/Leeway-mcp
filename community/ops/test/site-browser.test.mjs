// Browser test for the site side of Leeway Ops: the docs "/" shortcut next to the feedback form, the form's character
// counter, send time and 429 messages, and anchors below the fixed nav. Serves site/ on 127.0.0.1 with a stand-in
// for /api (no Leeway Ops needed) and drives a real Chrome through puppeteer-core.
//
// Usage: node ops/test/site-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome executable]
//    or: LEEWAY_PUPPETEER_DIR=... LEEWAY_CHROME=... npm run test:site-browser
// Not part of test:ops (it needs a browser); run it before merging changes to site/js/docs.js or feedback.js.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '../../../site');
const pupDir = process.argv[2] || process.env.LEEWAY_PUPPETEER_DIR;
const chrome = process.argv[3] || process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');
if (!pupDir) { console.error('usage: node ops/test/site-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome executable]'); process.exit(2); }
const puppeteer = createRequire(path.join(path.resolve(pupDir), 'package.json'))('puppeteer-core');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- static site + /api stand-in ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.woff2': 'font/woff2' };
const tickets = [];
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/api/t/event') { res.writeHead(204); return res.end(); }
  if (p === '/api/tickets' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const body = JSON.parse(b); tickets.push({ body, at: Date.now() });
      if (/please answer 429 global/.test(body.message)) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1200' }); return res.end(JSON.stringify({ error: 'busy', scope: 'global' })); }
      if (/please answer 429 network/.test(body.message)) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1200' }); return res.end(JSON.stringify({ error: 'busy', scope: 'network' })); }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'T-TEST23' }));
    });
    return;
  }
  const f = path.join(SITE, p.endsWith('/') ? `${p}index.html` : p);
  if (!f.startsWith(SITE) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-site-browser-'));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ['--no-first-run', '--no-default-browser-check'] });
const ctx = await browser.createBrowserContext();
const page = await ctx.newPage();
await page.setViewport({ width: 1280, height: 860 });
// A decided consent (declined), so the banner stays out of the way; no third-party request matters here.
await page.evaluateOnNewDocument(() => { try { localStorage.setItem('leeway_consent', JSON.stringify({ v: 1, analytics: false, ts: Date.now() })); } catch { /* ignore */ } });
await page.setRequestInterception(true);
page.on('request', (r) => (r.url().startsWith(BASE) ? r.continue() : r.respond({ status: 204, body: '' })));
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
const state = () => page.evaluate(() => ({ modalHidden: document.querySelector('.lw-modal')?.hidden ?? null, textarea: document.querySelector('.lw-modal textarea')?.value, contact: document.querySelector('.lw-modal input[name="contact"]')?.value, active: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName, search: document.getElementById('docsSearch')?.value, searchFocused: document.activeElement === document.getElementById('docsSearch') }));
async function openModal() {
  const fb = await page.$('footer [data-feedback]');
  await fb.evaluate((e) => e.scrollIntoView());
  await fb.click(); await sleep(300);
}

/* ---------- 1. docs.html: "/" inside the feedback modal is just a character ---------- */
try {
  await page.goto(`${BASE}/docs.html`, { waitUntil: 'domcontentloaded' }); await sleep(600);
  await openModal();
  await page.click('.lw-modal textarea');
  await page.keyboard.type('The link on /token.html is broken', { delay: 15 });
  let s = await state();
  check('docs.html: typing "/token.html" in the feedback message keeps every character and the modal open', s.textarea === 'The link on /token.html is broken' && s.modalHidden === false && !s.searchFocused && s.search === '', JSON.stringify(s));
  await page.click('.lw-modal input[name="contact"]');
  await page.keyboard.type('t.me/alice_dev', { delay: 15 });
  s = await state();
  check('docs.html: typing "t.me/alice_dev" in the contact field works', s.contact === 't.me/alice_dev' && s.modalHidden === false && !s.searchFocused, JSON.stringify(s));
  await page.focus('.lw-modal .lw-modal__x');
  await page.keyboard.press('/');
  s = await state();
  check('docs.html: "/" while the modal is open and focus is on a button does nothing', s.modalHidden === false && !s.searchFocused && s.search === '', JSON.stringify(s));
  await page.keyboard.press('Escape'); await sleep(200);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('/'); await sleep(50);
  s = await state();
  check('docs.html: with the modal closed, "/" on the page still jumps to the search box', s.modalHidden === true && s.searchFocused && s.search === '', JSON.stringify(s));
  await page.keyboard.type('a/b', { delay: 15 });
  s = await state();
  check('docs.html: "/" typed into the search box is a character there', s.search === 'a/b', JSON.stringify(s));
  await page.evaluate(() => { const d = document.createElement('div'); d.id = 'ce'; d.contentEditable = 'true'; d.textContent = ''; document.querySelector('main').prepend(d); d.focus(); });
  await page.keyboard.type('/x', { delay: 15 });
  const ce = await page.evaluate(() => ({ text: document.getElementById('ce').textContent, searchFocused: document.activeElement === document.getElementById('docsSearch') }));
  check('docs.html: "/" in a contenteditable element is a character there', ce.text === '/x' && !ce.searchFocused, JSON.stringify(ce));
} catch (e) { check(`docs.html scenario ran (${e.message})`, false); }

/* ---------- 2. feedback.html: counter, send time, 429 messages ---------- */
try {
  await page.goto(`${BASE}/feedback.html?page=${encodeURIComponent('/docs.html?token=secret#install')}`, { waitUntil: 'domcontentloaded' }); await sleep(400);
  const f = '#feedbackPage';
  await page.click(`${f} textarea`);
  await page.keyboard.type('🙂🙂🙂🙂🙂', { delay: 15 });
  const c1 = await page.$eval(`${f} [data-count]`, (e) => e.textContent);
  check('feedback.html: the counter counts characters as the service does (5 emoji -> 5)', c1 === '5', c1);
  await page.$eval(`${f} textarea`, (t) => { t.value = 'x'.repeat(4001); t.dispatchEvent(new Event('input', { bubbles: true })); });
  const c2 = await page.$eval(`${f} .lw-fb__count`, (e) => ({ n: e.textContent.trim(), over: e.classList.contains('is-over') }));
  check('feedback.html: over 4000 characters the counter turns red', c2.over && c2.n.startsWith('4001'), JSON.stringify(c2));
  await page.$eval(`${f} textarea`, (t) => { t.value = '🙂'.repeat(4000); t.dispatchEvent(new Event('input', { bubbles: true })); });
  const c3 = await page.$eval(`${f} .lw-fb__count`, (e) => ({ n: e.textContent.trim(), over: e.classList.contains('is-over') }));
  check('feedback.html: 4000 emoji are 4000 characters, within the limit (as the service counts)', !c3.over && c3.n.startsWith('4000'), JSON.stringify(c3));
  const pageField = await page.$eval(`${f} input[name="page"]`, (i) => i.value);
  check('feedback.html: the page field drops the query string', pageField === '/docs.html#install', pageField);
  await page.$eval(`${f} textarea`, (t) => { t.value = 'The install button does nothing on my machine.'; t.dispatchEvent(new Event('input', { bubbles: true })); });
  await sleep(2500);
  const clicked = Date.now();
  await page.click(`${f} .lw-fb__send`); await sleep(500);
  const last = tickets[tickets.length - 1];
  check('feedback.html: ts is the moment the ticket is sent, not when the form opened', last && last.body.ts >= clicked - 1500 && last.body.ts <= last.at + 1000 && last.body.page === '/docs.html#install', JSON.stringify(last?.body));
  await page.click(`${f} [data-again]`); await sleep(100);
  for (const [scope, re] of [['global', /from everyone/], ['network', /from your network/]]) {
    await page.$eval(`${f} textarea`, (t, s) => { t.value = `Test, please answer 429 ${s} now.`; t.dispatchEvent(new Event('input', { bubbles: true })); }, scope);
    await page.click(`${f} .lw-fb__send`); await sleep(400);
    const st = await page.$eval(`${f} .lw-fb__status`, (e) => e.textContent);
    check(`feedback.html: a ${scope} 429 gets its own message`, re.test(st) && /20 minutes/.test(st), st);
  }
} catch (e) { check(`feedback.html scenario ran (${e.message})`, false); }

/* ---------- 3. privacy.html#cookies lands below the fixed nav ---------- */
try {
  await page.goto(`${BASE}/privacy.html#cookies`, { waitUntil: 'domcontentloaded' }); await sleep(600);
  const pos = await page.evaluate(() => { const h = document.getElementById('cookies'); h.scrollIntoView(); return { top: h.getBoundingClientRect().top, nav: document.querySelector('.nav').getBoundingClientRect().bottom }; });
  check('privacy.html#cookies: the heading is below the fixed nav, not under it', pos.top >= pos.nav, JSON.stringify(pos));
} catch (e) { check(`privacy.html scenario ran (${e.message})`, false); }

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); server.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(failed ? `\n${failed} site browser check(s) failed` : '\nsite browser: all checks passed');
process.exit(failed ? 1 : 0);
