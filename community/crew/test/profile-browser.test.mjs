// Browser test for site/agent/index.html (Crew Pass M5): a real Chrome (puppeteer-core) loads published profiles
// written by the real profiles module (lib/profiles.mjs writeFiles) and verifies their Leeway Verified statements in
// the page with site/js/verified-core.js. Checks: a valid statement shows VERIFIED with the signed summary and
// details; an expired one EXPIRED (never valid); a tampered one INVALID with "Claimed, NOT verified" and no summary; a
// statement re-signed by another key INVALID with the 1.0 verifier's wording (the approved key is pinned); a hostile
// agent id is refused by the format check (the 1.0 agent id rule) and never rendered as a fact; hostile HTML, script
// and bidi text in fields that stay free text and ARE rendered (display name, approval channels, policy summary lines,
// all accepted by the verifier and the producer within their bounds) renders literally as text: no element is
// created and no script runs; a file for another name, a missing profile and a bad name are refused; the pretty URL
// /agent/<name> and ?name= both work; the badge loads; no page errors, no CSP violations, no request leaves the site;
// it fits a 390 px phone.
//
// Usage: node crew/test/profile-browser.test.mjs <dir with node_modules/puppeteer-core> [chrome executable]
//    or: LEEWAY_PUPPETEER_DIR=... LEEWAY_CHROME=... npm run test:crew-profile-browser   (skips with exit 0 when not available)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { normalizeCrewConfig, HERE } from '../lib/config.mjs';
import { openStore } from '../lib/store.mjs';
import { checkStatement, createProfiles } from '../lib/profiles.mjs';
import { makeChecker, makeOwnerKey, payloadFor, sign, statement, tmpRoot } from './m45-world.mjs';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../site');
const pupDir = process.argv[2] || process.env.LEEWAY_PUPPETEER_DIR;
const chrome = process.argv[3] || process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');
let puppeteer = null;
try { if (pupDir) puppeteer = createRequire(path.join(path.resolve(pupDir), 'package.json'))('puppeteer-core'); } catch { puppeteer = null; }
if (!puppeteer || !fs.existsSync(chrome)) { console.log(`- profile page browser test skipped (puppeteer-core in ${pupDir || '(no dir given)'}: ${puppeteer ? 'yes' : 'no'}, chrome: ${fs.existsSync(chrome) ? 'yes' : 'no'})`); process.exit(0); }

const t = makeChecker('agent profile page (browser)');
const { check } = t;
const tmp = tmpRoot();

/* ---------- published profiles, written by the real module ---------- */
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const cfg = normalizeCrewConfig({ ...RAW }, HERE, {});
const store = openStore(':memory:', { cfg });
const dir = path.join(tmp, 'public', 'agent');
const profiles = createProfiles({ store, dir });
const keyA = makeOwnerKey(); const keyB = makeOwnerKey();
const NOW = Date.now(); // the browser checks against its own clock
const publish = async (slug, name, st, fingerprint = keyA.fingerprint) => profiles.writeFiles({ slug, name, fingerprint, statement: JSON.stringify(st), publishedAt: NOW - 86400_000, updatedAt: NOW - 3600_000 });
const statusValid = await publish('valid-agent', 'Research Agent', statement(keyA, NOW, { agent: 'research', days: 7 }));
const statusExpired = await publish('expired-agent', 'Old Agent', statement(keyA, NOW, { agent: 'old', days: -1 }));
await publish('tampered-agent', 'Tampered Agent', statement(keyA, NOW, { agent: 'tampered' }));
const tf = path.join(dir, 'tampered-agent.json');
const td = JSON.parse(fs.readFileSync(tf, 'utf8'));
td.statement.payload.limits.per_tx_usd = 24; // after signing
fs.writeFileSync(tf, JSON.stringify(td));
await publish('rekeyed-agent', 'Rekeyed Agent', statement(keyB, NOW, { agent: 'rekeyed' }), keyA.fingerprint);
await publish('xss-agent', 'Safe Name', statement(keyA, NOW, { agent: '<img src=x onerror="window.__xss=2">' }));
const xf = path.join(dir, 'xss-agent.json');
const xd = JSON.parse(fs.readFileSync(xf, 'utf8'));
xd.name = '<img src=x onerror="window.__xss=1"><script>window.__xss=3</script>'; // a compromised file: the page must still show text
fs.writeFileSync(xf, JSON.stringify(xd));
await publish('wrongslug-agent', 'Wrong Slug', statement(keyA, NOW, { agent: 'w' }));
// hostile content the 1.0 verifier still accepts, in fields the page renders: approval channels (at most 64
// characters each) and policy summary lines (at most 160 for the producer), signed; plus a display name with HTML,
// script and a right-to-left override, as a compromised file would hold it (the producer's name rule refuses it)
const HOSTILE = {
  channels: ['<img src=x onerror="window.__xss=4">', '<script>window.__xss=5</script>'],
  summary: ['"><svg onload="window.__xss=6"></svg>', '</li><li><iframe src="javascript:window.__xss=7"></iframe>', '<a href="javascript:window.__xss=8">click</a> &amp; &lt;b&gt;'],
  name: '<img src=x onerror="window.__xss=9"><script>window.__xss=10</script>\u202Egnp.exe',
};
const hostilePayload = payloadFor(keyA, { agent: 'hostile-text', issuedAt: NOW - 3600_000, expiresAt: NOW + 7 * 86400_000, channels: HOSTILE.channels });
hostilePayload.policy_file = { sha256: 'ab'.repeat(32), rules: HOSTILE.summary.length, mode: 'restrict-only', summary: HOSTILE.summary };
const hostileSt = sign(hostilePayload, keyA);
const hostileCheck = await checkStatement(JSON.stringify(hostileSt), { now: NOW });
const xssRefused = await checkStatement(JSON.stringify(statement(keyA, NOW, { agent: '<img src=x onerror="window.__xss=2">' })), { now: NOW });
await publish('hostile-agent', 'Hostile Agent', hostileSt);
const hf = path.join(dir, 'hostile-agent.json');
fs.writeFileSync(hf, JSON.stringify({ ...JSON.parse(fs.readFileSync(hf, 'utf8')), name: HOSTILE.name }));
const wf = path.join(dir, 'wrongslug-agent.json');
fs.writeFileSync(wf, JSON.stringify({ ...JSON.parse(fs.readFileSync(wf, 'utf8')), slug: 'someone-else' }));
check('setup: the module wrote verified and expired badges for the valid and expired profiles', statusValid === 'verified' && statusExpired === 'expired');
check('setup: the producer accepts the hostile channels and summary lines (within their bounds), so they reach a published page', hostileCheck.ok, hostileCheck.error);
check('setup: the producer refuses the old hostile agent id (the 1.0 agent id rule: at most 32 letters, digits, _ . -)', !xssRefused.ok && /agent id must be 1 to 32 characters/.test(xssRefused.error), xssRefused.error);

/* ---------- a static server shaped like leeway.icu (deploy/leeway-web/Caddyfile) ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const SLUG = '[a-z0-9][a-z0-9-]{1,30}[a-z0-9]';
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f;
  let m;
  if ((m = new RegExp(`^/agent/(${SLUG})\\.json$`).exec(p))) f = path.join(dir, `${m[1]}.json`);
  else if ((m = new RegExp(`^/agent/badge/(${SLUG})\\.svg$`).exec(p))) f = path.join(dir, 'badge', `${m[1]}.svg`);
  else if (new RegExp(`^/agent/(${SLUG})/?$`).test(p) || p === '/agent/') f = path.join(SITE, 'agent', 'index.html');
  else f = path.join(SITE, p.endsWith('/') ? `${p}index.html` : p);
  const okRoot = f.startsWith(SITE) || f.startsWith(dir);
  if (!okRoot || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const profileDir = fs.mkdtempSync(path.join(tmp, 'chrome-'));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profileDir, args: ['--no-first-run', '--no-default-browser-check'] });

async function open(url, { width = 1280 } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width, height: 900, isMobile: width < 500, hasTouch: width < 500 });
  await page.setRequestInterception(true);
  const outside = [];
  page.on('request', (r) => { if (r.url().startsWith(BASE) || r.url().startsWith('data:') || r.url().startsWith('blob:')) r.continue(); else { outside.push(r.url()); r.respond({ status: 204, body: '' }); } });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.evaluateOnNewDocument(() => { document.addEventListener('securitypolicyviolation', (e) => { (window.__csp ||= []).push(`${e.violatedDirective} ${e.blockedURI}`); }); });
  await page.goto(`${BASE}${url}`, { waitUntil: 'load' });
  await page.waitForFunction(() => !/Loading/.test(document.getElementById('stateTitle').textContent) || !document.getElementById('profile').hidden, { timeout: 30000 }).catch((e) => console.log('  (wait: ' + e.message.slice(0, 120) + ')'));
  const view = await page.evaluate(() => ({
    profile: !document.getElementById('profile').hidden, state: document.getElementById('stateTitle').textContent, stateText: document.getElementById('stateText').textContent,
    name: document.getElementById('name').textContent, verdict: document.getElementById('verdict').textContent, verdictCls: document.getElementById('verdict').className,
    verdictText: document.getElementById('verdictText').textContent, summary: document.getElementById('summary').hidden ? null : document.getElementById('summary').textContent,
    factsTitle: document.getElementById('factsTitle').textContent, facts: document.getElementById('facts').textContent, checks: [...document.querySelectorAll('#checks li')].map((li) => li.textContent),
    snippet: document.getElementById('snippet').textContent, cli: document.getElementById('cli').textContent, title: document.title,
    csp: window.__csp || [], xss: window.__xss, imgs: document.querySelectorAll('main img:not(#badgeImg)').length,
  }));
  return { page, view, errors, outside, close: () => ctx.close() };
}

try {
  // valid, via the pretty URL
  {
    const { page, view, errors, outside, close } = await open('/agent/valid-agent');
    check('valid statement: VERIFIED (green), the signed summary, "What the owner signed"', view.profile && view.verdict === 'VERIFIED' && /ag-badge--verified/.test(view.verdictCls) && /Agent research is guarded/.test(view.summary || '') && view.factsTitle === 'What the owner signed', JSON.stringify(view).slice(0, 400));
    check('valid: details show limits, who approves spends, the on-chain limit, validity and the owner key', /Per transaction\$25/.test(view.facts) && /Who approves spends/.test(view.facts) && /a human, for every spend above \$1/.test(view.facts) && /On-chain limitnone claimed/.test(view.facts) && view.facts.includes(keyA.fingerprint));
    check('valid: the checks ran in the browser (format, signature, issuer pinned to the approved key, time, consistency)', view.checks.some((c) => /^✓signature/.test(c)) && view.checks.some((c) => /^✓issuer.*expected owner key/.test(c)) && view.checks.some((c) => /^✓time/.test(c)) && view.checks.some((c) => /^✓consistency/.test(c)));
    check('valid: the README snippet and the CLI command name this profile and key', view.snippet === `[![Guarded by Leeway · verified](${BASE}/agent/badge/valid-agent.svg)](${BASE}/agent/valid-agent)` && view.cli.includes(keyA.fingerprint) && view.title === 'Research Agent · Guarded by Leeway');
    check('valid: the verdict says whose key signed it and when Leeway reviewed it, not who the owner is', view.verdictText.startsWith(`Signed by key ${keyA.fingerprint}. Reviewed by Leeway on `) && /Valid until/.test(view.verdictText));
    check("valid: approval channels are labelled as the owner's own words, not reviewed by Leeway", /Approval channelsowner-key-cli \(the owner's own words, not reviewed by Leeway\)/.test(view.facts), view.facts.slice(0, 300));
    const badge = await page.$eval('#badgeImg', (i) => i.complete && i.naturalWidth > 0);
    check('valid: the badge SVG loads', badge);
    check('valid: no page errors, no CSP violations, no request outside the site', errors.length === 0 && view.csp.length === 0 && outside.length === 0, `${errors.join(' | ')} ${view.csp.join(' | ')} ${outside.join(' | ')}`);
    await close();
  }
  // ?name= form
  {
    const { view, close } = await open('/agent/?name=valid-agent');
    check('the ?name= form shows the same profile', view.profile && view.verdict === 'VERIFIED' && view.name === 'Research Agent');
    await close();
  }
  // expired
  {
    const { view, errors, close } = await open('/agent/expired-agent');
    check('expired statement: EXPIRED (grey), never VERIFIED, "no longer attested", no summary', view.profile && view.verdict === 'EXPIRED' && /ag-badge--expired/.test(view.verdictCls) && /expired at/.test(view.verdictText) && /no longer attested/.test(view.factsTitle) && view.summary === null && view.checks.some((c) => /^✗time.*expired at/.test(c)), JSON.stringify(view).slice(0, 300));
    check('expired: no page errors', errors.length === 0, errors.join(' | '));
    await close();
  }
  // tampered
  {
    const { view, close } = await open('/agent/tampered-agent');
    check('tampered statement: INVALID (red), "Claimed, NOT verified", no summary, the signature check fails', view.profile && view.verdict === 'INVALID' && /ag-badge--invalid/.test(view.verdictCls) && /NOT verified/.test(view.factsTitle) && view.summary === null && view.checks.some((c) => /^✗signature/.test(c)) && /Do not rely on this profile/.test(view.verdictText));
    await close();
  }
  // signed by another key than the approved one
  {
    const { view, close } = await open('/agent/rekeyed-agent');
    check('statement signed by another key than the one the profile was approved with: INVALID, the issuer check names the signing key and says it is not the expected one', view.verdict === 'INVALID' && /ag-badge--invalid/.test(view.verdictCls) && view.checks.includes(`✗issuersigned by ${keyB.fingerprint}, not by the expected key`) && view.checks.some((c) => /^✓signature/.test(c)) && /Do not rely on this profile/.test(view.verdictText) && view.summary === null, JSON.stringify(view.checks));
    await close();
  }
  // hostile text
  {
    const { page, view, errors, close } = await open('/agent/xss-agent');
    const cardHidden = await page.evaluate(() => document.getElementById('facts').closest('.ag-card').hidden && document.getElementById('facts').children.length === 0);
    check('a hostile agent id (outside the 1.0 rule) fails the format check in the browser: INVALID, no fact is rendered from it', view.verdict === 'INVALID' && view.checks.some((c) => /^✗format.*agent_id/.test(c)) && cardHidden && !view.facts.includes('onerror') && view.summary === null, JSON.stringify(view.checks).slice(0, 200));
    check('hostile name in that file is shown as text: no element injected, no script ran', view.name === '<img src=x onerror="window.__xss=1"><script>window.__xss=3</script>' && view.xss === undefined && view.imgs === 0 && view.csp.length === 0, JSON.stringify({ name: view.name, xss: view.xss, imgs: view.imgs, csp: view.csp }));
    check('hostile agent id: no page errors', errors.length === 0, errors.join(' | '));
    await close();
  }
  {
    const { page, view, errors, close } = await open('/agent/hostile-agent');
    const dom = await page.evaluate(() => ({
      nameKids: document.getElementById('name').children.length,
      rules: [...document.querySelectorAll('#facts ul li')].map((li) => ({ text: li.textContent, kids: li.children.length })),
      injected: document.querySelectorAll('main script, main iframe, main img:not(#badgeImg), #facts svg, #name svg, #facts a, #name a').length,
      verdictKids: document.getElementById('verdictText').children.length,
    }));
    check('hostile but accepted statement reaches the render path: VERIFIED, the facts card is shown', view.profile && view.verdict === 'VERIFIED' && view.factsTitle === 'What the owner signed', `${view.verdict} ${JSON.stringify(view.checks).slice(0, 200)}`);
    check('hostile display name (HTML, script, right-to-left override) renders literally via textContent: exact text, no child element', view.name === HOSTILE.name && dom.nameKids === 0 && view.title === `${HOSTILE.name} · Guarded by Leeway`, JSON.stringify(view.name));
    check('hostile approval channels render literally in the facts', HOSTILE.channels.every((c) => view.facts.includes(c)) && /\(the owner's own words, not reviewed by Leeway\)/.test(view.facts), view.facts.slice(0, 300));
    check('hostile policy summary lines render one literal list item each, with no child element', dom.rules.length === HOSTILE.summary.length && dom.rules.every((r, i) => r.text === HOSTILE.summary[i] && r.kids === 0), JSON.stringify(dom.rules));
    check('hostile text: no element was created from it (no script, iframe, img, svg or link) and no script ran', dom.injected === 0 && view.xss === undefined && view.imgs === 0, JSON.stringify({ injected: dom.injected, xss: view.xss, imgs: view.imgs }));
    check('hostile text: no CSP violation and no page error (nothing even tried to run)', view.csp.length === 0 && errors.length === 0, `${view.csp.join(' | ')} ${errors.join(' | ')}`);
    await close();
  }
  // a file for another name, a missing profile, a bad name, the bare index
  {
    let o = await open('/agent/wrongslug-agent');
    check('a file whose slug is another name is refused ("malformed, or belongs to another name")', !o.view.profile && /cannot be shown/.test(o.view.state) && /another name/.test(o.view.stateText));
    await o.close();
    o = await open('/agent/missing-agent');
    check('a missing profile: "No such profile"', !o.view.profile && o.view.state === 'No such profile' && /missing-agent/.test(o.view.stateText));
    await o.close();
    o = await open('/agent/?name=..%2F..%2Fetc%2Fpasswd');
    check('a bad name is refused before any request', !o.view.profile && o.view.state === 'No such profile' && !(await o.page.evaluate(() => performance.getEntriesByType('resource').some((e) => /\.json/.test(e.name)))));
    await o.close();
    o = await open('/agent/');
    check('the bare /agent/ page explains where profiles live', !o.view.profile && o.view.state === 'Agent profiles' && /@LeewayProBot/.test(o.view.stateText));
    await o.close();
  }
  // phone
  {
    const { page, errors, close } = await open('/agent/valid-agent', { width: 390 });
    const fit = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    check('the profile page fits a 390 px phone (no horizontal scroll), no page errors', fit && errors.length === 0, errors.join(' | '));
    await close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
t.done();
