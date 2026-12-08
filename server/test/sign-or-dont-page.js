// Sign or Don't? (site/sign-or-dont.html) in Chrome: a smoke test with screenshots. Not part of `npm test` (it needs
// Chrome and puppeteer-core); the offline checks are server/test/sign-or-dont.js.
//   - every case, opened by its link (#c=<id>) and answered: the verdict the page shows is extension/background.js's
//   - today's five, played to the end: the score is judged against Guard's verdicts, the share text, the streak, the
//     result kept across a reload, "Play more"
//   - with localStorage throwing, the game still plays to the end
//   - keyboard: the answer buttons work with Enter and focus moves to the result
//   - no request leaves the page's origin, no console error, no horizontal scroll at 390 px
//   - screenshots at 1440 and 390 px wide
// Usage: node test/sign-or-dont-page.js [shots dir]   (puppeteer-core from PUPPETEER_DIR, default D:/leeway-tmp/shot)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const siteDir = path.join(root, 'site');
const shots = process.argv[2] || path.join(os.tmpdir(), 'leeway-sod-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 500); console.log(`${cond ? '✓' : '✕'} ${name}${x && !cond ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };

let puppeteer = null;
try { puppeteer = createRequire(path.join(process.env.PUPPETEER_DIR || 'D:/leeway-tmp/shot', 'package.json'))('puppeteer-core'); } catch { puppeteer = null; }
const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find((p) => fs.existsSync(p));
if (!puppeteer || !chrome) { console.log('no puppeteer-core or Chrome: nothing to run'); process.exit(0); }

/* the extension's verdicts, from its own background.js, for comparison */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sod-page-'));
for (const f of ['sod-cases.js', 'sod-replay.js']) fs.copyFileSync(path.join(siteDir, 'js', f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
const S = await import(pathToFileURL(path.join(tmp, 'sod-cases.js')).href);
const R = await import(pathToFileURL(path.join(tmp, 'sod-replay.js')).href);
const ext = await R.bootGuard(() => import(pathToFileURL(path.join(root, 'extension', 'background.js')).href));
const verdict = {};
for (const c of S.CASES) verdict[c.id] = (await ext.analyze(S.buildCase(c))).verdict;

/* a static server for site/ */
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain' };
const srv = http.createServer((q, r) => {
  const p = decodeURIComponent(q.url.split('?')[0].split('#')[0]);
  const f = path.join(siteDir, p === '/' ? 'index.html' : p);
  if (!f.startsWith(path.normalize(siteDir)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' }); r.end(fs.readFileSync(f));
});
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const origin = `http://127.0.0.1:${srv.address().port}`;
const URL_ = `${origin}/sign-or-dont.html`;

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--no-sandbox', '--disable-gpu'], timeout: 60000 });
const requests = [], errors = [];
async function open(ctx, url, { width = 1440, height = 900, blockStorage = false } = {}) {
  const page = await ctx.newPage();
  await page.setViewport({ width, height });
  page.on('request', (rq) => requests.push(rq.url()));
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  if (blockStorage) await page.evaluateOnNewDocument(() => { Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }); });
  await page.goto(url, { waitUntil: 'networkidle0', timeout: 45000 });
  await page.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
  return page;
}
const reveal = async (page, pick) => {
  await page.click(pick === 'sign' ? '#btnSign' : '#btnDont');
  await page.waitForSelector('#guardCard[data-verdict]', { timeout: 30000 });
  return page.evaluate(() => ({ verdict: document.getElementById('guardCard').dataset.verdict, result: document.getElementById('result').textContent, id: document.getElementById('wallet').dataset.case }));
};
const nextRound = async (page) => { await page.click('#btnNext'); await page.waitForFunction(() => !document.getElementById('ask').hidden || !document.getElementById('done').hidden, { timeout: 10000 }); };

try {
  /* every case by its link */
  {
    const ctx = await browser.createBrowserContext();
    const bad = [];
    for (const c of S.CASES) {
      const page = await open(ctx, `${URL_}#c=${c.id}`);
      const pick = verdict[c.id] === 'SAFE_TO_SIGN' ? 'sign' : 'dont';
      const r = await reveal(page, pick);
      if (r.id !== c.id || r.verdict !== verdict[c.id] || !r.result.startsWith('Right.')) bad.push(`${c.id}: page ${r.id} ${r.verdict} "${r.result}", extension ${verdict[c.id]}`);
      if (c.id === 'router-drainer') {
        const wall = await page.$eval('#wallet', (e) => e.textContent);
        check('the drainer case shows a transaction to the "Uniswap Universal Router" with the execute calldata, and the chip', /Uniswap Universal Router/.test(wall) && /execute\(bytes,bytes\[\],uint256\)/.test(wall) && /Test request built from a real pattern/.test(wall), wall.slice(0, 200));
        const card = await page.$eval('#guardCard', (e) => e.textContent);
        check('… Guard\'s card lists the steps, the plain-wallet pull and the look-alike line', /Step 2: Permit2: move 25000 USDC/.test(card) && /Look-alike address/.test(card) && /Do not sign/.test(card), card.slice(0, 300));
        await page.screenshot({ path: path.join(shots, 'sod-1440-reveal-drainer.png'), fullPage: true });
      }
      await page.close();
    }
    check(`all ${S.CASES.length} cases opened by link show the extension's verdict, and the matching answer is judged right`, bad.length === 0, bad.slice(0, 3).join('; '));
    await ctx.close();
  }

  /* today's five, played to the end */
  const today = S.dayKey();
  const daily = S.dailyCases(today);
  {
    const ctx = await browser.createBrowserContext();
    const page = await open(ctx, URL_);
    await page.screenshot({ path: path.join(shots, 'sod-1440-round.png'), fullPage: true });
    const first = await page.$eval('#wallet', (e) => e.dataset.case);
    const shown = await page.evaluate(() => Object.fromEntries(['ask', 'reveal', 'done', 'dots'].map((id) => [id, getComputedStyle(document.getElementById(id)).display !== 'none'])));
    check('before an answer: the question and the round dots are visible, the reveal and the score are not', shown.ask && shown.dots && !shown.reveal && !shown.done, JSON.stringify(shown));
    check(`the first round is today's case of the day (${daily[0].id})`, first === daily[0].id, first);
    const ids = [];
    for (let i = 0; i < S.ROUNDS; i++) {
      const r = await reveal(page, 'dont');
      ids.push(r.id);
      if (i < S.ROUNDS - 1) await nextRound(page);
    }
    const want = daily.map((c) => (verdict[c.id] === 'SAFE_TO_SIGN' ? 0 : 1)).reduce((a, b) => a + b, 0);
    check('the five rounds are today\'s set, in order', ids.join() === daily.map((c) => c.id).join(), ids.join());
    await nextRound(page);
    const done = await page.evaluate(() => ({ title: document.getElementById('doneTitle').textContent, share: document.getElementById('shareText').value, streak: document.getElementById('statStreak').textContent, focus: document.activeElement?.id }));
    const dayNo = S.dayNumber(today);
    check(`answering "Don't sign" five times scores ${want}/5, judged against Guard's verdicts`, done.title === `Day ${dayNo}: ${want}/5`, done.title);
    const marks = daily.map((c) => (verdict[c.id] === 'SAFE_TO_SIGN' ? '❌' : '✅')).join('');
    check('the share text: "Sign or Don\'t? Day N: S/5 ✅", one mark per round, the page address, nothing else', done.share === `Sign or Don't? Day ${dayNo}: ${want}/5 ✅\n${marks}\nleeway.icu/sign-or-dont.html`, JSON.stringify(done.share));
    check('the streak starts at 1 and focus moves to the score', done.streak === '1' && done.focus === 'doneTitle', JSON.stringify(done));
    await page.screenshot({ path: path.join(shots, 'sod-1440-done.png'), fullPage: true });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('body[data-ready="1"]');
    const again = await page.evaluate(() => ({ done: !document.getElementById('done').hidden, title: document.getElementById('doneTitle').textContent, streak: document.getElementById('statStreak').textContent }));
    check('after a reload today\'s result is kept (localStorage) and the streak still says 1', again.done && again.title === done.title && again.streak === '1', JSON.stringify(again));
    await page.click('#btnMore');
    await page.waitForFunction(() => !document.getElementById('ask').hidden);
    const practice = await page.evaluate(() => ({ title: document.getElementById('roundTitle').textContent, id: document.getElementById('wallet').dataset.case, dots: document.getElementById('dots').hidden && getComputedStyle(document.getElementById('dots')).display === 'none' }));
    check('"Play more" starts a practice round with a case outside today\'s set', /^Practice round 1$/.test(practice.title) && !daily.some((c) => c.id === practice.id) && practice.dots, JSON.stringify(practice));
    const r = await reveal(page, 'sign');
    check('… whose verdict is the extension\'s too', r.verdict === verdict[r.id], `${r.id}: ${r.verdict} vs ${verdict[r.id]}`);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('leeway-sod-v1')));
    check('practice rounds do not change today\'s score', stored.days[S_TODAY()]?.right?.length === 5, JSON.stringify(stored).slice(0, 200));
    await ctx.close();
  }

  /* storage blocked */
  {
    const ctx = await browser.createBrowserContext();
    const page = await open(ctx, URL_, { blockStorage: true });
    for (let i = 0; i < S.ROUNDS; i++) { await reveal(page, 'sign'); await nextRound(page); }
    const done = await page.evaluate(() => !document.getElementById('done').hidden && document.getElementById('doneTitle').textContent);
    check('with localStorage throwing, the five rounds still play to a score', /^Day \d+: \d\/5$/.test(done || ''), String(done));
    await ctx.close();
  }

  /* keyboard, phone width */
  {
    const ctx = await browser.createBrowserContext();
    const page = await open(ctx, `${URL_}#c=permit2-batch-wallet`, { width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('390 px: no horizontal scroll', overflow <= 0, `${overflow}px wider`);
    await page.screenshot({ path: path.join(shots, 'sod-390-round.png'), fullPage: true });
    await page.focus('#btnDont');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#guardCard[data-verdict]');
    const k = await page.evaluate(() => ({ focus: document.activeElement?.id, verdict: document.getElementById('guardCard').dataset.verdict, live: document.getElementById('announce').textContent }));
    check('keyboard: Enter on "Don\'t sign" reveals Guard\'s verdict, focus moves to the result, the result is announced', k.focus === 'result' && k.verdict === 'DO_NOT_SIGN' && /^Right\. Guard says: Do not sign\./.test(k.live), JSON.stringify(k));
    const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('390 px: no horizontal scroll after the reveal either', overflow2 <= 0, `${overflow2}px wider`);
    await page.screenshot({ path: path.join(shots, 'sod-390-reveal.png'), fullPage: true });
    const labels = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => !b.textContent.trim() && !b.getAttribute('aria-label')).length);
    check('every button has a name', labels === 0, String(labels));
    await page.goto('about:blank');
    const p2 = await open(ctx, `${URL_}#c=router-drainer`, { width: 390, height: 844 });
    await reveal(p2, 'sign');
    await p2.screenshot({ path: path.join(shots, 'sod-390-reveal-drainer.png'), fullPage: true });
    // the done screen at phone width
    const p3 = await open(ctx, URL_, { width: 390, height: 844 });
    for (let i = 0; i < S.ROUNDS; i++) { await reveal(p3, 'dont'); await nextRound(p3); }
    await p3.screenshot({ path: path.join(shots, 'sod-390-done.png'), fullPage: true });
    await ctx.close();
  }

  /* the home page links */
  {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setRequestInterception(true);
    page.on('request', (rq) => (rq.url().startsWith(origin) ? rq.continue() : rq.abort()));
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${origin}/index.html#guard`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const link = await page.$eval('#guard a.gd-quiz', (a) => a.getAttribute('href')).catch(() => null);
    check('index.html: the Guard section links the quiz', link === 'sign-or-dont.html', String(link));
    await ctx.close();
  }

  const foreign = [...new Set(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && u !== 'about:blank'))];
  check(`no request leaves the page's origin (${requests.length} requests, all ${origin})`, foreign.length === 0, foreign.slice(0, 5).join(', '));
  check('no page error or console error', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
function S_TODAY() { return S.dayKey(); }

console.log(`\nscreenshots: ${shots}`);
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} Sign or Don't page checks passed`);
process.exit(failed ? 1 : 0);
