// Leeway Guard live demo, in a real browser (Guard WP-4): headless Chromium, muted, a scratch profile, the site served
// from this checkout on 127.0.0.1 under the name leeway.icu (host-resolver rules; every other host name resolves to
// nothing, so the browser reaches no third party). Guard is loaded unpacked from a temporary copy whose background
// answers the network from the demo's own recorded tape (site/js/sod-replay.js) instead of PublicNode, GoPlus or a
// price API. No wallet is installed and none is touched; the page's fake wallet has no key.
//   A. with Guard: the ping answers on leeway.icu (version, on) and nowhere else, no global marker, the page runs
//      live; every demo button opens Guard's own card with the verdict the page's label shows (read from Guard's popup
//      history), Reject gives 4001 and the demo wallet never sees the request, Continue on the transfer reaches the
//      demo wallet, which answers with a made-up hash; the look-alike case catches the remembered recipient
//   B. without Guard: the page says so, offers the store links and shows a replay, labelled as one, of the card
//      Guard's own code builds; every label equals its replay card's verdict
//   Both pages at 360 and 390 px wide: nothing scrolls sideways.
// The page's CSP has no 'unsafe-eval', so the test never asks Playwright to evaluate a string in the page
// (waitForFunction does, on some Playwright versions): it polls with page.evaluate(fn) instead.
// Screenshots go to the shots dir; with --site-assets the five card crops the landing shows are written to
// site/assets/guard/, with the page's and Guard's clock both set to SITE_CLOCK, so dates on the cards (a Permit2
// deadline) are not already past when the images are published.
//
// Usage: node test/demo-page.test.mjs <dir with node_modules/playwright> [chromium executable] [shots dir] [--site-assets]
// Ran with Playwright 1.63 (C:/Users/50 cent/Desktop/synnot) and the review's 1.49.1.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '..');
const root = path.resolve(extDir, '..');
const siteDir = path.join(root, 'site');
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const siteAssets = process.argv.includes('--site-assets');
const [pwDir, exe, shotsDir = path.join(os.tmpdir(), 'leeway-guard-demo-shots')] = args;
if (!pwDir) { console.error('usage: node test/demo-page.test.mjs <playwright dir> [chromium exe] [shots dir] [--site-assets]'); process.exit(1); }
const { chromium } = await import(pathToFileURL(path.join(pwDir, 'node_modules', 'playwright', 'index.mjs')).href);
fs.mkdirSync(shotsDir, { recursive: true });
const D = await import(pathToFileURL(path.join(siteDir, 'js', 'guard-demo-cases.js')).href).catch(async () => {
  // site/js has no package.json: load it from a copy marked as a module
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-demo-cases-'));
  for (const f of ['guard-demo-cases.js', 'sod-cases.js']) fs.copyFileSync(path.join(siteDir, 'js', f), path.join(t, f));
  fs.writeFileSync(path.join(t, 'package.json'), '{"type":"module"}');
  return import(pathToFileURL(path.join(t, 'guard-demo-cases.js')).href);
});
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
const has3009 = fs.existsSync(path.join(extDir, 'lib', 'eip3009.js'));
const siteHas3009 = fs.existsSync(path.join(siteDir, 'js', 'guard', 'lib', 'eip3009.js'));
const expected = (c, x402) => (c.expectWithoutX402 && !x402 ? c.expectWithoutX402 : c.expect);
// only with --site-assets: 28 days after the date of the sanctions list Guard bundles, 12:00 UTC. Later than the build
// date, so a Permit2 deadline on a card is not already past when the images are published, and inside STALE_DAYS (30),
// so no card says the list is old. Re-run with --site-assets whenever the bundled list changes.
const { SANCTIONS } = await import(pathToFileURL(path.join(extDir, 'lib', 'sanctions-list.js')).href);
const SITE_CLOCK = Date.parse(`${SANCTIONS.list_date}T12:00:00Z`) + 28 * 86_400_000;
// a running clock moved to SITE_CLOCK (Date.now, new Date() and Date() alike; everything else is the real Date)
const clockShim = (at) => `(() => { const R = Date, off = ${at} - R.now(); globalThis.Date = new Proxy(R, { construct: (t, a, nt) => (a.length ? Reflect.construct(t, a, nt) : new R(R.now() + off)), apply: () => new R(R.now() + off).toString(), get: (t, k, r) => (k === 'now' ? () => R.now() + off : Reflect.get(t, k, r)) }); })();`;
// poll in the page with page.evaluate(fn): works under a CSP without 'unsafe-eval'
async function until(page, fn, arg, { timeout = 15000, every = 100 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await page.evaluate(fn, arg).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await page.waitForTimeout(every);
  }
}
const ready = (page) => until(page, () => document.body?.dataset.ready === '1');

/* ---------- the site, served from this checkout ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let rel = decodeURIComponent(url.pathname);
  if (rel.includes('..')) { res.writeHead(400); return res.end(); }
  let file = path.join(siteDir, ...rel.split('/').filter(Boolean));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    if (!rel.endsWith('/')) { res.writeHead(301, { Location: `${rel}/` }); return res.end(); }
    file = path.join(file, 'index.html');
  }
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const RULES = `MAP leeway.icu:80 127.0.0.1:${port}, MAP other.example:80 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`;

/* ---------- the extension under test: a copy whose network is the demo's recorded tape ---------- */
const NET_SHIM = `// TEST ONLY (extension/test/demo-page.test.mjs): the network answers come from the demo's recorded tape.
${siteAssets ? clockShim(SITE_CLOCK) : ''}
import { replayFetch } from './test-replay.js';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const base = ${JSON.stringify({ ...D.buildCase(D.CASES[0]).tape, logs: [], approvalLogs: true })};
let tape = base;
const replay = replayFetch(() => tape);
globalThis.fetch = async (url, init) => {
  // the simulation traces the native value the transaction sends (from, to, amount), as eth_simulateV1 does
  try {
    const b = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (b && b.method === 'eth_simulateV1') {
      const tx = b.params[0].blockStateCalls.flatMap((x) => x.calls).find((c) => c.to && BigInt(c.value || 0) > 0n);
      tape = { ...base, logs: tx ? [{ token: NATIVE, from: tx.from, to: tx.to, amount: String(BigInt(tx.value)) }] : [] };
    }
  } catch { tape = base; }
  return replay(url, init);
};
`;
function testCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-guard-demo-ext-'));
  for (const f of fs.readdirSync(extDir)) if (!['test', 'dist', 'node_modules'].includes(f)) fs.cpSync(path.join(extDir, f), path.join(dir, f), { recursive: true });
  fs.copyFileSync(path.join(siteDir, 'js', 'sod-replay.js'), path.join(dir, 'test-replay.js'));
  fs.writeFileSync(path.join(dir, 'test-net-shim.js'), NET_SHIM);
  const bg = path.join(dir, 'background.js');
  fs.writeFileSync(bg, `import './test-net-shim.js';\n${fs.readFileSync(bg, 'utf8')}`);
  return dir;
}

const D_COUNT = D.CASES.length;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

async function launch(withGuard) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-guard-demo-profile-'));
  const dir = withGuard ? testCopy() : null;
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    ...(exe && { executablePath: exe }),
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
    args: ['--headless=new', '--mute-audio', '--no-first-run', '--disable-sync', `--host-resolver-rules=${RULES}`,
      ...(dir ? [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] : ['--disable-extensions'])],
  });
  const external = [];
  context.on('request', (r) => { const u = r.url(); if (!/^(http:\/\/(leeway\.icu|other\.example)\/|chrome-extension:|data:|blob:)/.test(u)) external.push(u); });
  return { context, profile, external };
}

/** The Guard card's box on the page (inside its closed shadow root), read through the DevTools protocol. */
async function cardBox(page, context) {
  const cdp = await context.newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    let found = null;
    const walk = (n, inGuard) => {
      if (found) return;
      const g = inGuard || n.nodeName === 'LEEWAY-GUARD';
      const cls = (n.attributes || []).reduce((acc, v, i, a) => (i % 2 === 0 && v === 'class' ? a[i + 1] : acc), '');
      if (g && /(^|\s)card(\s|$)/.test(cls)) { found = n; return; }
      for (const k of [...(n.children || []), ...(n.shadowRoots || [])]) walk(k, g);
    };
    walk(root, false);
    if (!found) return null;
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: found.backendNodeId });
    const [x1, y1, , , x2, y2] = model.border;
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  } catch { return null; } finally { await cdp.detach().catch(() => {}); }
}

/* ---------- A. with Guard ---------- */
console.log('A. with Guard loaded');
{
  const { context, profile, external } = await launch(true);
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extId}/popup.html`);
  const history = () => ext.evaluate(() => chrome.storage.local.get(['history', 'stats', 'recipients']));
  const page = await context.newPage();
  if (siteAssets) await page.addInitScript(clockShim(SITE_CLOCK));
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // the ping on another site: no answer, no global marker
  await page.goto('http://other.example/guard/try/');
  await ready(page);
  const elsewhere = await page.evaluate(() => new Promise((res) => { const got = []; addEventListener('leeway-guard:pong', (e) => got.push(e.detail)); dispatchEvent(new CustomEvent('leeway-guard:ping')); setTimeout(() => res({ got, marker: typeof window.__leewayGuard, eth: typeof window.ethereum }), 600); }));
  check('another site (other.example): the ping gets no answer and there is no __leewayGuard global', elsewhere.got.length === 0 && elsewhere.marker === 'undefined', JSON.stringify(elsewhere));

  await page.goto('http://leeway.icu/guard/try/');
  await ready(page);
  const pong = await page.evaluate(() => new Promise((res) => { const got = []; addEventListener('leeway-guard:pong', (e) => got.push(e.detail)); dispatchEvent(new CustomEvent('leeway-guard:ping')); setTimeout(() => res(got), 600); }));
  let answer = null;
  try { answer = JSON.parse(pong[0]); } catch { /* none */ }
  check(`leeway.icu: the ping answers { guard: true, version: ${manifest.version}, active: true }`, pong.length === 1 && answer?.guard === true && answer.version === manifest.version && answer.active === true, JSON.stringify(pong));
  const state = await page.evaluate(() => ({ mode: document.body.dataset.mode, status: document.getElementById('status').dataset.state, title: document.getElementById('statusTitle').textContent, install: document.getElementById('install').hidden, eth: typeof window.ethereum, marker: typeof window.__leewayGuard, wrapped: window.__leewayDemo.wrapped() }));
  check('the page runs live: "Leeway Guard <version> is on", no install buttons, the demo wallet wrapped by Guard', state.mode === 'live' && state.status === 'live' && state.title.includes(manifest.version) && state.install === true && state.wrapped === true, JSON.stringify(state));
  check('no real wallet is touched: window.ethereum is undefined, and there is no __leewayGuard global', state.eth === 'undefined' && state.marker === 'undefined', JSON.stringify(state));
  const tags = await page.evaluate(() => [...document.querySelectorAll('.gp-case__mode')].map((e) => e.textContent));
  check('live: each case is tagged live, none as a replay', tags.length === D_COUNT && tags.every((t) => /^Live/.test(t)), JSON.stringify(tags));
  await page.screenshot({ path: path.join(shotsDir, 'a-01-try-live.png'), fullPage: true });

  const crops = { approve: 'card-approve.png', permit2: 'card-permit2.png', lookalike: 'card-lookalike.png', sanctioned: 'card-sanctioned.png', transfer: 'card-transfer.png' };
  let n = 2;
  for (const c of D.CASES) {
    const before = (await history()).stats?.checked ?? 0;
    await page.waitForTimeout(900); // past ARM_MS since the last card closed
    await page.bringToFront();
    await page.locator(`#case-${c.id}`).scrollIntoViewIfNeeded();
    const seenBefore = await page.evaluate(() => window.__leewayDemo.seen().length);
    await page.click(`#run-${c.id}`);
    let h;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) { h = await history(); if ((h.stats?.checked ?? 0) > before) break; await page.waitForTimeout(200); }
    await until(page, () => document.querySelector('leeway-guard') != null, null, { timeout: 10000 });
    await page.waitForTimeout(800); // overlay animation
    const shot = `a-${String(n++).padStart(2, '0')}-${c.id}-card.png`;
    await page.screenshot({ path: path.join(shotsDir, shot) });
    const box = await cardBox(page, context);
    if (box) {
      const pad = 14;
      const clip = { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.width + 2 * pad, height: box.height + 2 * pad };
      await page.screenshot({ path: path.join(shotsDir, `card-${c.id}.png`), clip });
      if (siteAssets && crops[c.id]) { fs.mkdirSync(path.join(siteDir, 'assets', 'guard'), { recursive: true }); fs.copyFileSync(path.join(shotsDir, `card-${c.id}.png`), path.join(siteDir, 'assets', 'guard', crops[c.id])); }
    }
    const verdict = h.history?.[0]?.verdict;
    const want = expected(c, has3009);
    const label = await page.evaluate((id) => document.getElementById(`case-${id}`).dataset.expect, c.id);
    const goOn = c.id === 'transfer';
    await page.bringToFront();
    if (goOn) { await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); } // Reject has the focus on a red card: Tab to "Sign anyway"
    else await page.keyboard.press('Escape');
    await until(page, (id) => ['continued', 'rejected', 'error'].includes(document.getElementById(`case-${id}`).dataset.outcome), c.id, { timeout: 10000 });
    const out = await page.evaluate((id) => ({ outcome: document.getElementById(`case-${id}`).dataset.outcome, text: document.getElementById(`out-${id}`).textContent, seen: window.__leewayDemo.seen() }), c.id);
    const asked = out.seen.slice(seenBefore).filter((m) => !['eth_chainId', 'eth_accounts'].includes(m));
    check(`${c.id}: Guard's card says ${verdict} (expected ${want}${c.expectWithoutX402 ? `; this Guard ${has3009 ? 'decodes' : 'does not decode'} EIP-3009` : ''})`, verdict === want, h.history?.[0]?.method);
    if (!c.expectWithoutX402 || has3009) check(`${c.id}: the page's label (${label}) is the verdict on Guard's card`, label === verdict);
    else console.log(`  note: ${c.id}: the label for a build that answers the ping is ${label}; this extension/ has the ping but no x402 check yet (card: ${verdict}). Merge Guard WP-2 before WP-4.`);
    if (goOn) check(`${c.id}: Sign anyway → the demo wallet got the request and answered with a made-up hash; the page says "Continued"`, out.outcome === 'continued' && asked.join() === 'eth_sendTransaction' && /Continued\..*0x[0-9a-f]{4}…[0-9a-f]{4}/.test(out.text), JSON.stringify(out));
    else check(`${c.id}: Reject → 4001, the demo wallet never saw the request; the page says "Rejected"`, out.outcome === 'rejected' && asked.length === 0 && /4001/.test(out.text), JSON.stringify({ outcome: out.outcome, asked }));
    if (c.id === 'transfer') {
      const mem = (await history()).recipients || [];
      check('after Continue on the transfer, Guard remembers the demo friend (locally, in the extension)', mem.some((r) => r.address === D.FRIEND.toLowerCase()), JSON.stringify(mem));
    }
  }
  await page.screenshot({ path: path.join(shotsDir, `a-${String(n++).padStart(2, '0')}-try-after.png`), fullPage: true });
  await page.goto('http://leeway.icu/guard/');
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shotsDir, 'a-landing-1280.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('http://leeway.icu/guard/try/');
  await ready(page);
  await page.screenshot({ path: path.join(shotsDir, 'a-try-390.png'), fullPage: true });
  check('no page error', errors.length === 0, errors.join(' | '));
  check('the browser requested nothing outside the local site and the extension', external.length === 0, external.slice(0, 5).join(', '));
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

/* ---------- B. without Guard ---------- */
console.log('\nB. without Guard');
{
  const { context, profile, external } = await launch(false);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('http://leeway.icu/guard/try');
  await ready(page);
  const state = await page.evaluate(() => ({ url: location.pathname, mode: document.body.dataset.mode, status: document.getElementById('status').dataset.state, title: document.getElementById('statusTitle').textContent, text: document.getElementById('statusText').textContent, install: document.getElementById('install').hidden, links: [...document.querySelectorAll('#install a')].map((a) => a.href), eth: typeof window.ethereum, tags: [...document.querySelectorAll('.gp-case__mode')].map((e) => e.textContent) }));
  check('/guard/try redirects to /guard/try/; without Guard the page says so and shows the Chrome and Firefox links', state.url === '/guard/try/' && state.mode === 'page' && state.status === 'missing' && state.install === false && state.links.length === 2 && state.links.every((u) => /chromewebstore\.google\.com|addons\.mozilla\.org/.test(u)), JSON.stringify(state));
  check('the replay is labelled as one: the status line and every case\'s tag', /^Replay:/.test(state.title) && /replay/.test(state.text) && /not a live check/.test(state.text) && state.tags.length === D_COUNT && state.tags.every((t) => /^Replay/.test(t)), JSON.stringify({ title: state.title, tags: state.tags }));
  await page.screenshot({ path: path.join(shotsDir, 'b-01-try-1280.png'), fullPage: true });
  for (const c of D.CASES) {
    await page.click(`#run-${c.id}`);
    await until(page, (id) => document.querySelector(`#out-${id} .gc`) != null, c.id, { timeout: 20000 });
    const got = await page.evaluate((id) => { const g = document.querySelector(`#out-${id} .gc`); return { verdict: g?.dataset.verdict ?? null, tag: g?.querySelector('.gc__tag')?.textContent ?? null, label: document.getElementById(`case-${id}`).dataset.expect, chip: document.getElementById(`expect-${id}`).textContent }; }, c.id);
    const want = expected(c, siteHas3009);
    check(`${c.id}: the replay card says ${got.verdict} (expected ${want}), tagged Replay; the label above it says the same (${got.chip})`, got.verdict === want && got.tag === 'Replay' && got.label === got.verdict, JSON.stringify(got));
  }
  const seen = await page.evaluate(() => window.__leewayDemo.seen());
  check('without Guard the demo wallet is never asked anything (the page shows Guard\'s verdict instead)', seen.length === 0, seen.join(','));
  await page.locator('#case-approve').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shotsDir, 'b-02-try-cards-1280.png'), fullPage: true });
  await page.goto('http://leeway.icu/guard/');
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shotsDir, 'b-landing-1280.png'), fullPage: true });
  // phones: nothing may scroll sideways
  for (const w of [360, 390]) {
    await page.setViewportSize({ width: w, height: 844 });
    for (const [name, url] of [['landing', 'http://leeway.icu/guard/'], ['try', 'http://leeway.icu/guard/try/']]) {
      await page.goto(url);
      if (name === 'try') { await ready(page); await page.click('#run-x402'); await until(page, () => document.querySelector('#out-x402 .gc') != null); }
      else await page.waitForTimeout(400);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, body: document.body.scrollWidth, client: document.documentElement.clientWidth, inner: innerWidth }));
      check(`${name} at ${w} px: nothing scrolls sideways (content ${m.scroll} px, view ${m.client} px)`, m.scroll <= m.client && m.body <= m.client, JSON.stringify(m));
      await page.screenshot({ path: path.join(shotsDir, `b-${name}-${w}.png`), fullPage: true });
    }
  }
  check('no page error', errors.length === 0, errors.join(' | '));
  check('the browser requested nothing outside the local site', external.length === 0, external.slice(0, 5).join(', '));
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

server.close();
console.log(failed ? `\n${failed} demo check(s) failed` : '\nall demo page checks passed');
process.exit(failed ? 1 : 0);
