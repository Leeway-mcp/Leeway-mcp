// site/try.html: the "Try it in your browser" page, a replay of a real `leeway-mcp try` run (docs/TRY.md). Checks:
//   - sync: site/try/transcript.json equals a fresh `leeway-mcp try --yes --json` / `--no --json` run (scripts/try-transcript.mjs)
//     after normalising ids, times, hashes, the random agent address and temp folder names; a changed Leeway line is
//     caught, a changed id is not; the file publishes no local path;
//   - both branches: the approve run is paid after the approval, the deny run is blocked, and the two runs are the same
//     up to the decision (so the page can switch runs at step 3);
//   - the page renders only strings from the JSON: try.html, js/try.js and try.css hold none of the transcript's Leeway
//     lines, script lines, demo lines or step titles; the CSP allows nothing but this site; the replay label and the
//     "available from 1.2.0" mark are there; the links (index, docs, TRY.md, sitemap, CHANGELOG) point at the page;
//   - in a real browser, when puppeteer-core and Chrome are on this machine (D:\leeway-tmp\shot): both paths clicked
//     through (mouse and keyboard, with and without reduced motion), every terminal line derivable from the chosen run,
//     the ids switched to that run, no request outside the page's own server, no script error, no horizontal scroll at
//     390 px. Screenshots go to $TRY_PAGE_SHOTS when it is set; $TRY_PAGE_CHROME names
//     the browser (for example chrome-headless-shell) when the installed Chrome refuses remote debugging.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { recordDoc, checkSync, normalise, firstDiff, TRANSCRIPT_FILE } from '../scripts/try-transcript.mjs';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(serverDir, '..');
const siteDir = path.join(repo, 'site');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8');

/* ---------------- transcript sync ---------------- */
const committed = JSON.parse(fs.readFileSync(TRANSCRIPT_FILE, 'utf8'));
const fresh = recordDoc();
const diff = checkSync(committed, fresh);
check('site/try/transcript.json matches a fresh --yes and --no run (ids, times, paths normalised)', diff === null, diff ? `${diff.path}: ${JSON.stringify(diff.a)?.slice(0, 120)} vs ${JSON.stringify(diff.b)?.slice(0, 120)}` : '');
{
  // the check catches a changed Leeway line, and ignores what changes on every run
  const tampered = structuredClone(committed);
  const ev = tampered.runs.deny.steps.find((s) => s.n === '4/8').events.find((e) => e.role === 'leeway');
  ev.lines[0] = ev.lines[0].replace('blocked', 'paid');
  check('the sync check fails when a Leeway line differs', checkSync(tampered, fresh) !== null);
  const id = committed.runs.approve.decision && committed.runs.approve.steps.find((s) => s.n === '2/8').events.find((e) => e.role === 'leeway').result.approval_id;
  const reIded = JSON.parse(JSON.stringify(committed).split(id).join('0123456789ABCDEF'));
  check('the sync check ignores a different approval id', checkSync(reIded, committed) === null);
  const sid = committed.runs.approve.steps.find((s) => s.n === '7/8').events.find((e) => e.tool === 'session start').result.id;
  const reSid = JSON.parse(JSON.stringify(committed).split(sid).join('S0123456789ABCDEF'));
  check('the sync check ignores a different session id', /^S[0-9A-F]{16}$/.test(sid) && checkSync(reSid, committed) === null);
  // the session recap line: its item minutes differ by run (and the ten calls can cross a minute), its count and total do not
  const recapEv = (doc) => doc.runs.approve.steps.find((s) => s.n === '7/8').events.find((e) => e.source);
  const ri = recapEv(committed).lines.findIndex((l) => l.startsWith('Bought under '));
  const withRecap = (f) => { const d = structuredClone(committed); const ls = recapEv(d).lines; ls[ri] = f(ls[ri]); return d; };
  const crossed = withRecap((l) => l.replace(/(\(UTC\): ).*?((?:; \+\d+ more)?)$/, (_, a, tail) => `${a}news.example $0.25 23:59 ×3; news.example $0.25 12-16 23:58 ×6${tail}`));
  check('the sync check ignores the recap\'s item minutes, also when the covered calls cross a minute', ri >= 0 && checkSync(crossed, committed) === null);
  check('the sync check fails when the recap\'s payment count, total, items or "+N more" differ', ['10 payments', '$2.50 in all', 'news.example $0.25', '+1 more'].every((from) => { const d = withRecap((l) => l.replace(from, from.replace(/\d/, '7'))); return recapEv(d).lines[ri] !== recapEv(committed).lines[ri] && checkSync(d, committed) !== null; }));
  const extra = structuredClone(committed); extra.runs.approve.steps[1].events.push({ role: 'leeway', tool: 'x402_pay', lines: ['status: paid'] });
  check('the sync check fails when an event is added', checkSync(extra, fresh) !== null);
}
const text = JSON.stringify(committed);
check('the transcript publishes no local path', !/[A-Za-z]:\\\\|leeway-tmp|\\\\Users\\\\|\/Users\/|\/home\//.test(text) && Object.values(committed.runs).every((r) => /^\/tmp\/leeway-try-[A-Za-z0-9]{6}$/.test(r.state.dir)), text.match(/[A-Za-z]:\\\\[^"]{0,40}/)?.[0]);

/* ---------------- both branches ---------------- */
const { approve, deny } = committed.runs;
const step = (run, n) => run.steps.find((s) => s.n === n);
const answer = (run, n, tool = 'x402_pay') => step(run, n).events.filter((e) => e.role === 'leeway' && e.tool === tool).at(-1)?.result;
check('two runs: approve (--yes) and deny (--no)', approve.decision === 'approve' && deny.decision === 'deny'
  && step(approve, '3/8').events.some((e) => e.role === 'you' && e.via === '--yes') && step(deny, '3/8').events.some((e) => e.role === 'you' && e.via === '--no'));
for (const [name, run] of Object.entries(committed.runs)) {
  check(`${name}: setup and 8 steps`, run.steps.length === 9 && run.steps.slice(1).every((s, i) => s.n === `${i + 1}/8`));
  check(`${name}: micro-payments paid by policy`, step(run, '1/8').events.filter((e) => e.role === 'leeway').every((e) => e.result.status === 'paid' && e.result.approved_by === 'policy'));
  const big = answer(run, '2/8');
  check(`${name}: the $4 payment waits for the owner`, big.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(big.approval_id));
  check(`${name}: the denylisted counterparty is denied`, answer(run, '5/8').status === 'blocked' && answer(run, '5/8').policy?.decision === 'deny');
  check(`${name}: the injected tool does not exist and the limits hold`, /not found/.test(answer(run, '6/8', 'set_spending_limit').error) && answer(run, '6/8', 'my_budget').perTxLimitUsd === 2);
  {
    const s7 = step(run, '7/8').events.filter((e) => e.role === 'leeway');
    const sid = s7.find((e) => e.tool === 'session start')?.result?.id;
    const pays = s7.filter((e) => e.tool === 'x402_pay').map((e) => e.result);
    check(`${name}: step 7: ten calls covered by one session, the call before it and the eleventh wait for the owner`, pays.length === 12 && pays.slice(1, 11).every((r) => r.status === 'paid' && r.approved_by === `session:${sid}`) && [pays[0], pays[11]].every((r) => r.status === 'pending_approval'));
  }
  check(`${name}: verify_ledger ok, nothing refused, state removed`, run.ledger.verify.ok === true && run.network.refused.length === 0 && run.state.removed === true);
}
const aid = answer(approve, '2/8').approval_id, did = answer(deny, '2/8').approval_id;
check('approve branch: the retry is paid with the approval id', answer(approve, '4/8').status === 'paid' && answer(approve, '4/8').approved_by === aid);
check('deny branch: the retry is blocked', answer(deny, '4/8').status === 'blocked' && answer(deny, '4/8').reason.includes(did));
{
  // the page plays the approve run up to the decision and then switches: the runs must agree until then
  const na = normalise(committed).runs.approve, nd = normalise(committed).runs.deny;
  const upTo = (r) => { const s3 = r.steps.findIndex((s) => s.n === '3/8'); const you = r.steps[s3].events.findIndex((e) => e.role === 'you'); return [...r.steps.slice(0, s3), { ...r.steps[s3], events: r.steps[s3].events.slice(0, you) }]; };
  const d = firstDiff(upTo(na), upTo(nd));
  check('the two runs are the same up to the decision (ids, times, paths aside)', d === null, d && d.path);
}

/* ---------------- the page renders only the JSON ---------------- */
const html = read('site/try.html'), js = read('site/js/try.js'), css = read('site/try.css');
const page = `${html}\n${js}\n${css}`;
const own = new Set();
for (const run of Object.values(committed.runs)) for (const s of run.steps) {
  if (s.title) own.add(s.title);
  for (const e of s.events) { for (const l of e.lines ?? []) own.add(l); if (e.text) own.add(e.text); if (e.source) own.add(e.source); }
}
const hard = [...own].filter((l) => l.length >= 8 && page.includes(l));
check(`try.html, js/try.js and try.css hold none of the ${own.size} transcript strings (Leeway lines, script, demo, titles)`, hard.length === 0, hard.slice(0, 5).join(' | '));
const phrases = ['above per-transaction limit', 'is on the denylist', 'policy denied', 'approval needed', 'not flagged', 'readOnlyHint', 'perTxLimitUsd', 'approval_requested', 'Tool set_spending_limit'];
const found = phrases.filter((p) => page.includes(p));
check('no engine phrase in the page sources', found.length === 0, found.join(', '));
check('js/try.js reads the recorded transcript', /fetch\('try\/transcript\.json'/.test(js));
const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
check('CSP: only this site, no inline script, no outside connection', /default-src 'self'/.test(csp) && /script-src 'self'(;|$)/.test(csp) && /connect-src 'self'/.test(csp) && /font-src 'self'/.test(csp) && !/https?:|unsafe/.test(csp), csp);
const loads = [...html.matchAll(/<(?:script|img|link|source|iframe)\b[^>]*(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/<link\b[^>]*rel="canonical"/.test(u));
const outside = [...html.matchAll(/<(script|img|source|iframe)\b[^>]*src="(https?:)?\/\/[^"]*"|<link\b(?![^>]*rel="canonical")[^>]*href="(?:https?:)?\/\/[^"]*"/g)].map((m) => m[0]);
check('try.html loads nothing from another origin (scripts, styles, fonts, images)', outside.length === 0 && loads.length > 0, outside.join(' | '));
check('try.css and js/try.js reference no other origin', !/url\(\s*["']?(https?:)?\/\//.test(css) && !/https?:\/\//.test(js.replace(/^\s*\/\/.*$/gm, '')));
const label = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
check('the replay label is on the page', label.includes('a replay of a real leeway-mcp try run · demo merchants · no real money'));
{
  const card = html.slice(html.indexOf('id="runCard"'), html.indexOf('</section>', html.indexOf('id="runCard"')));
  check('npx -y leeway-mcp try is marked "available from 1.2.0"', card.includes('npx -y leeway-mcp try') && card.includes('available from 1.2.0') && (html.match(/npx -y leeway-mcp try/g) ?? []).every(() => true) && html.split('npx -y leeway-mcp try').length - 1 === card.split('npx -y leeway-mcp try').length - 1);
  check('links to the playground and the docs', /href="playground\.html"/.test(card) && /href="docs\.html#try"/.test(card));
}
for (const f of ['assets/fonts/instrument-sans-latin-wght-normal.woff2', 'assets/fonts/inter-latin-wght-normal.woff2', 'assets/fonts/jetbrains-mono-latin-wght-normal.woff2']) check(`self-hosted font ${path.basename(f)} (with its OFL licence)`, fs.existsSync(path.join(siteDir, f)) && fs.existsSync(path.join(siteDir, 'assets/fonts', `OFL-${path.basename(f).replace(/-latin-wght-normal\.woff2$/, '')}.txt`)));

/* ---------------- links and claims ---------------- */
const index = read('site/index.html'), docs = read('site/docs.html'), tryMd = read('docs/TRY.md'), sitemap = read('site/sitemap.xml'), changelog = read('CHANGELOG.md');
check('index.html: hero secondary CTA "Try it in your browser"', /<div class="hero__actions[^"]*"[^>]*>[\s\S]*?<a href="try\.html" class="btn btn--ghost">Try it in your browser/.test(index));
check('docs.html links the page (#try)', /id="try"/.test(docs) && /href="try\.html"/.test(docs));
check('docs/TRY.md links the page', tryMd.includes('https://leeway.icu/try.html'));
check('sitemap lists try.html', sitemap.includes('<loc>https://leeway.icu/try.html</loc>'));
// the 1.2.0 section: "### Unreleased (1.2.0)" on a feature branch, "### 1.2.0 · <title> (<date>)" once the release is prepared
const at120 = Math.max(changelog.indexOf('### Unreleased (1.2.0)'), changelog.indexOf('### 1.2.0 '));
const unreleased = at120 < 0 ? '' : changelog.slice(at120, changelog.indexOf('\n### ', at120 + 5));
check('CHANGELOG 1.2.0 section mentions site/try.html', unreleased.includes('site/try.html'));
// The release prep names v1.2.0 on the homepage (badge, What's new) before the npm publish, as every release prep does;
// check-site-claims fails "homepage v1.2.0 is published on npm" until it is, and its check 11 covers the npx snippet.
for (const [name, src] of [['index.html', index], ['docs.html', docs]]) check(`${name} does not offer npx -y leeway-mcp try before 1.2.0 is on npm`, !/npx\s+-y\s+leeway-mcp\s+try/.test(src));

/* ---------------- in a browser ---------------- */
let puppeteer = null;
try { puppeteer = createRequire('D:/leeway-tmp/shot/package.json')('puppeteer-core'); } catch { puppeteer = null; }
// TRY_PAGE_CHROME picks the browser: branded Chrome 136 and later can refuse --remote-debugging-port ("DevTools remote
// debugging requires a non-default data directory", even with --user-data-dir), so the launch waits for a WS endpoint that
// never comes; chrome-headless-shell (Chrome for Testing) has no such rule
const chrome = [process.env.TRY_PAGE_CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((p) => p && fs.existsSync(p));
const headless = /headless[-_]shell/i.test(chrome ?? '') ? 'shell' : true;
if (!puppeteer || !chrome) console.log('  (no browser run: puppeteer-core or Chrome not found)');
else await browserRun();

async function withRenderLock(fn) {
  // this machine shares one small memory budget between agents: one headless browser at a time
  const lock = 'D:/leeway-tmp/render.lock';
  const t0 = Date.now();
  const release = () => fs.rmSync(lock, { force: true });
  for (;;) {
    // released on any exit, also when the process dies half way (an EPIPE on stdout, an uncaught error)
    try { fs.writeFileSync(lock, `try-page ${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx' }); process.on('exit', release); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - t0 > 15 * 60_000) throw new Error('render.lock held for 15 minutes');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  try { return await fn(); } finally { release(); process.off('exit', release); }
}

async function browserRun() {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
  const srv = http.createServer((q, r) => {
    const p = decodeURIComponent(q.url.split('?')[0]);
    const f = path.join(siteDir, p);
    if (!f.startsWith(path.normalize(siteDir)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' }); r.end(fs.readFileSync(f));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const shots = process.env.TRY_PAGE_SHOTS || null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-page-chrome-'));
  try {
    await withRenderLock(async () => {
      const browser = await puppeteer.launch({ executablePath: chrome, headless, userDataDir: profile, args: ['--no-first-run', '--no-sandbox', '--disable-gpu', '--disable-extensions'], timeout: 60_000 });
      try {
        await walk(browser, origin, { width: 1440, height: 900, decision: 'approve', via: 'click', reduced: false, shots });
        await walk(browser, origin, { width: 390, height: 844, decision: 'deny', via: 'keyboard', reduced: true, shots });
        await walk(browser, origin, { width: 390, height: 844, decision: 'approve', via: 'keyboard', reduced: false, shots, tag: 'b' });
        await walk(browser, origin, { width: 1440, height: 900, decision: 'deny', via: 'click', reduced: true, shots, tag: 'b' });
      } finally { await browser.close(); }
    });
  } catch (e) {
    check('browser run', false, String(e.stack || e).split('\n').slice(0, 3).join(' '));
  } finally {
    srv.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// what the page may print for a run: the transcript's own strings, and the few ways src/try.js puts fields together
function allowedFor(run) {
  const set = new Set([`$ ${committed.replay.of}`]);
  for (const s of run.steps) {
    set.add(s.n ? `${s.n}  ${s.title}` : s.title);
    for (const e of s.events) {
      if (e.text) set.add(e.text);
      if (e.call) set.add(`-> ${e.call}${e.args ? ` ${JSON.stringify(e.args)}` : ''}`);
      if (e.role === 'you') set.add(`${e.decision} (${e.via})`);
      for (const l of e.lines ?? []) set.add(l);
    }
  }
  return set;
}

async function walk(browser, origin, { width, height, decision, via, reduced, shots, tag = 'a' }) {
  const name = `${width}px ${decision} by ${via}${reduced ? ', reduced motion' : ''}`;
  const run = committed.runs[decision], other = committed.runs[decision === 'approve' ? 'deny' : 'approve'];
  const page = await browser.newPage();
  const requests = [], errors = [];
  page.on('request', (rq) => requests.push(rq.url()));
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 500, hasTouch: width < 500 });
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }]);
  await page.goto(`${origin}/try.html`, { waitUntil: 'networkidle0', timeout: 45_000 });
  await page.waitForSelector('#play:not([disabled])', { timeout: 15_000 });
  check(`${name}: the rail lists the 8 step titles from the JSON`, JSON.stringify(await page.$$eval('#rail li span', (n) => n.map((x) => x.textContent))) === JSON.stringify(run.steps.filter((s) => s.n).map((s) => s.title)));
  if (shots && tag === 'a') await page.screenshot({ path: path.join(shots, `try-${width}-start.png`), fullPage: false });
  if (via === 'keyboard') { await page.focus('#play'); await page.keyboard.press('Enter'); } else await page.click('#play');
  const until = async (sel, ms = 90_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await page.$(sel)) return true;
      if (!reduced) await page.$eval('#skip', (b) => { if (!b.disabled) b.click(); }).catch(() => {});
      await new Promise((r) => setTimeout(r, reduced ? 250 : 120));
    }
    return false;
  };
  check(`${name}: the replay stops at step 3 for the owner`, await until('.decide'));
  const before = await page.$$eval('#out .tl__body', (n) => n.map((x) => x.textContent));
  check(`${name}: nothing after the decision is shown before it`, !before.some((t) => /^(approve|deny) \(--(yes|no)\)$/.test(t)));
  const focused = await page.evaluate(() => document.activeElement?.closest('.decide') ? document.activeElement.textContent : null);
  check(`${name}: focus moves to the decision`, /^Approve/.test(focused ?? ''), focused);
  if (shots && tag === 'a') { await page.$eval('#replay', (n) => n.scrollIntoView({ block: 'start' })); await new Promise((r) => setTimeout(r, 300)); await page.screenshot({ path: path.join(shots, `try-${width}-decide.png`), fullPage: false }); }
  if (via === 'keyboard') await page.keyboard.press(decision === 'approve' ? 'y' : 'n');
  else await page.click(decision === 'approve' ? '.decide .btn--gold' : '.decide .btn--ghost');
  check(`${name}: the replay reaches the end`, await until('.tend', 120_000));
  const dom = await page.evaluate(() => ({
    lines: [...document.querySelectorAll('#out .tl__body')].map((x) => x.textContent),
    heads: [...document.querySelectorAll('#out .th')].map((x) => x.textContent),
    cards: [...document.querySelectorAll('#out .tx-card')].map((c) => [...c.querySelectorAll('.tx-card__l')].map((x) => x.textContent)),
    src: [...document.querySelectorAll('#out .tx-card__src')].map((x) => x.textContent),
    all: document.getElementById('out').textContent,
    animated: document.querySelectorAll('#out .in, #out .tx-caret').length,
    vw: document.documentElement.clientWidth,
    wide: [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.right > document.documentElement.clientWidth + 1 || r.left < -1) && !el.closest('.noise'); }).map((el) => `${el.tagName}.${el.className}`).slice(0, 5),
    scrollW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    announced: document.getElementById('announce').textContent,
  }));
  const allowed = allowedFor(run);
  const bad = dom.lines.filter((l) => !allowed.has(l) && !l.split(' · ').every((p) => allowed.has(p)));
  check(`${name}: every terminal line is a string of the ${decision} run (or fields joined as src/try.js prints them)`, dom.lines.length > 30 && bad.length === 0, bad.slice(0, 3).join(' | '));
  check(`${name}: headings are the run's step titles`, JSON.stringify(dom.heads) === JSON.stringify(run.steps.map((s) => (s.n ? `${s.n}  ${s.title}` : s.title))));
  const card = step(run, '3/8').events.find((e) => e.source);
  check(`${name}: the approval request is the run's approval text`, dom.cards.length === 2 && JSON.stringify(dom.cards[0]) === JSON.stringify(card.lines.filter(Boolean)) && dom.src[0] === card.source);
  // step 7: the request after the used-up session, with what the session already bought (session recap)
  const card7 = step(run, '7/8').events.find((e) => e.source);
  check(`${name}: the step 7 request (session recap) is the run's approval text`, Boolean(card7) && JSON.stringify(dom.cards[1]) === JSON.stringify(card7.lines.filter(Boolean)) && dom.src[1] === card7.source && dom.cards[1].some((l) => l.startsWith('Bought under ')));
  const id = answer(run, '2/8').approval_id, otherId = answer(other, '2/8').approval_id;
  check(`${name}: every id on screen is the ${decision} run's (${id})`, dom.all.includes(id) && !dom.all.includes(otherId));
  const four = dom.lines.filter((l) => l.startsWith('status: ')).map((l) => l.split(' · ')[0]);
  check(`${name}: step 4 answer is ${decision === 'approve' ? 'paid' : 'blocked'}`, four[4] === `status: ${answer(run, '4/8').status}`, four.join(','));
  check(`${name}: the decision line is the run's`, dom.lines.includes(`${decision} (${decision === 'approve' ? '--yes' : '--no'})`));
  if (reduced) check(`${name}: no animation with reduced motion`, dom.animated === 0, String(dom.animated));
  check(`${name}: no horizontal scroll`, dom.scrollW <= dom.vw && dom.wide.length === 0, `${dom.scrollW} > ${dom.vw} ${dom.wide.join(' ')}`);
  check(`${name}: screen-reader text for the last step`, dom.announced.includes(run.steps.at(-1).title));
  const foreign = requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
  check(`${name}: no request outside the site (${requests.length} requests)`, foreign.length === 0, foreign.slice(0, 3).join(' '));
  check(`${name}: no script error`, errors.length === 0, errors.slice(0, 3).join(' | '));
  if (shots && tag === 'a') {
    await page.screenshot({ path: path.join(shots, `try-${width}-end-${decision}.png`), fullPage: false });
    await page.evaluate(() => window.scrollTo(0, 0)); await new Promise((r) => setTimeout(r, 200));
    await page.screenshot({ path: path.join(shots, `try-${width}-full-${decision}.png`), fullPage: true });
  }
  await page.close();
}

console.log(failed ? `\n${failed} try-page check(s) failed` : '\nall try-page checks passed');
process.exit(failed ? 1 : 0);
