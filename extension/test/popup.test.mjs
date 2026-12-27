// Leeway Guard popup and first run (WP-3), offline: the unmodified background.js, popup.js and welcome.js run against a
// tiny DOM built from the real popup.html / welcome.html (test/fake-dom.mjs), a fake extension API and a mocked fetch
// that counts every request. No browser, no network.
//   1. lib/check-input.js is the Mini App's check-input.mjs byte for byte below the vendor note (git blob id)
//   2. "Check an address" (lib/address-check.js) with a mocked RPC and GoPlus: lists, look-alike, payment links, code
//      (wallet / contract / EIP-7702), reputation, network failure, chains Guard does not read
//   3. the popup: no request at all until Check is pressed, then the check runs in the background; status, lists,
//      memory, links, the tools slot, the version line
//   4. the check message answers Guard's own pages only, never a content script
//   5. the welcome page opens once on install, never on an update; its content and links
//   6. the survey card is shown until dismissed once; the "What's new" line once per version
//   7. packaging: pack.mjs ships the welcome page and the fonts, and the pages load nothing remote
// Usage: node test/popup.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from './fake-dom.mjs';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s).toLowerCase();

const SANCTIONED = '0x0330070fd38ec3bb94f58fa55d40368271e9e54a';
const EOA = '0x1111111111111111111111111111111111111111';
const CONTRACT = '0x3333333333333333333333333333333333333333';
const DELEGATED = '0x5555555555555555555555555555555555555555';
const DELEGATE = '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b'; // MetaMask's stateless delegator (lib/eip7702-core.js KNOWN_DELEGATES)
const FLAGGED = '0x6666666666666666666666666666666666666666';
const UNKNOWN_TOKEN = '0x7777777777777777777777777777777777777777';
const USED = '0x1a2b000000000000000000000000000000009f0e';
const TWIN = '0x1a2bffffffffffffffffffffffffffffffff9f0e'; // same first 4 and last 4 hex characters as USED
const SUFFIX = '0x9999000000000000000000000000000000009f0e'; // same last 4 only
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

/* ---------------- mocked network: every request counted ---------------- */
const requests = [];
let netDown = false;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  requests.push(u);
  if (netDown) throw new TypeError('Failed to fetch');
  if (u.includes('gopluslabs.io/api/v1/address_security/')) {
    const a = lc(u.split('/').pop());
    return json({ code: 1, result: a === FLAGGED ? { phishing_activities: '1', stealing_attack: '1', contract_address: '0' } : { phishing_activities: '0', contract_address: '0' } });
  }
  if (u.includes('gopluslabs.io')) return json({ code: 1, result: {} });
  if (!u.includes('publicnode.com')) return json({});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_getCode') {
    const a = lc(params[0]);
    return json({ jsonrpc: '2.0', id: 1, result: a === CONTRACT || a === USDC_BASE ? '0x6080604052' : a === DELEGATED ? `0xef0100${DELEGATE.slice(2)}` : '0x' });
  }
  if (method === 'eth_call') return json({ jsonrpc: '2.0', id: 1, result: '0x' }); // no decimals(): not an ERC-20
  return json({ jsonrpc: '2.0', id: 1, result: '0x' });
};

/* ---------------- fake extension API ---------------- */
const BASE_URL = 'chrome-extension://guardtest/';
const store = {};
let onMessage;
const installed = [];
const created = [];
let manifestVersion = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8')).version;
let activeTab = { url: 'https://app.example/swap' };
const POPUP_SENDER = { id: 'guardtest', url: `${BASE_URL}popup.html` };
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { for (const x of [k].flat()) delete store[x]; },
  } },
  runtime: {
    onMessage: { addListener: (f) => { onMessage = f; } },
    onInstalled: { addListener: (f) => { installed.push(f); } },
    onStartup: { addListener: () => {} },
    getURL: (p) => `${BASE_URL}${p}`,
    getManifest: () => ({ version: manifestVersion }),
    sendMessage: (msg) => new Promise((res) => onMessage(msg, POPUP_SENDER, res)),
  },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {}, create: async (o) => { created.push(o); return { id: created.length }; }, query: async () => [activeTab] },
};
await import('../background.js');
const send = (msg, sender = POPUP_SENDER) => new Promise((res) => onMessage(msg, sender, res));
check('loading the background makes no request', requests.length === 0, requests.join(' '));

/* ---------------- 1. vendored parser ---------------- */
console.log('1. lib/check-input.js');
{
  const text = fs.readFileSync(path.join(ext, 'lib', 'check-input.js'), 'utf8').replace(/\r\n/g, '\n');
  const mark = '// (end of the vendor note)\n';
  const body = text.includes(mark) ? text.slice(text.indexOf(mark) + mark.length) : '';
  const blob = crypto.createHash('sha1').update(`blob ${Buffer.byteLength(body)}\0`).update(body).digest('hex');
  check('below the vendor note it is community/crew/lib/miniapp/check-input.mjs (git blob bb17c81c, origin/main @ 111e1696)', blob === 'bb17c81c05df3ce29c6653ed45bb636a63f8fec3', blob);
  const original = path.join(ext, '..', 'community', 'crew', 'lib', 'miniapp', 'check-input.mjs');
  if (fs.existsSync(original)) check('and byte for byte the copy in this tree', fs.readFileSync(original, 'utf8').replace(/\r\n/g, '\n') === body);
  check('it imports nothing (the popup loads it)', !/^\s*import\s/m.test(body));
}

/* ---------------- 2. check an address ---------------- */
console.log('2. lib/address-check.js');
const { checkAddress, PROBE_CHAINS } = await import('../lib/address-check.js');
const { hint } = await import('../lib/check-hint.js');
const { ctx } = await import('../lib/chains.js');
const row = (r, key) => r.rows?.find((x) => x.key === key);
{
  const before = requests.length;
  const hints = [EOA, `base:${EOA}`, `eip155:8453:${EOA}`, `ethereum:${USDC_BASE}@8453/transfer?address=${EOA}&uint256=1500000`, 'https://api.example/paid', 'send to 0x1111111111111111111111111111111111111111 pls', 'hello', ''].map(hint);
  check('the typing hint is offline: no request for 8 inputs', requests.length === before);
  check('hint: address / chain-named / CAIP-10', /^Address 0x1111…1111 · press Check$/.test(hints[0].text) && /on Base/.test(hints[1].text) && /on Base/.test(hints[2].text), JSON.stringify(hints.slice(0, 3)));
  check('hint: an EIP-681 link names chain, recipient and token', /Payment link \(EIP-681\) on Base · to 0x1111…1111 · token 0x8335…2913/.test(hints[3].text), hints[3].text);
  check('hint: a URL points to the Mini App; text around an address asks for the address only; junk is named', /Mini App/.test(hints[4].text) && hints[5].tone === 'warn' && /only the address/.test(hints[5].text) && hints[6].tone === 'warn' && hints[7].text === '', JSON.stringify(hints.slice(4)));
}
{
  const r = await checkAddress(ctx, SANCTIONED);
  const lists = row(r, 'lists');
  check('a sanctioned address → red, "Flagged: do not send", the list name and date in the row', r.ok && r.tone === 'bad' && r.title === 'Flagged: do not send' && lists?.tone === 'bad' && /OFAC SDN list \(dated 2026-12-18\)/.test(lists.text), JSON.stringify(r));
  check('… and the summary says what it means without repeating the row', /^This address is on the OFAC SDN list: sending to it, approving it or signing for it is a hard no\.$/.test(r.summary), r.summary);
}
{
  const r = await checkAddress(ctx, `ethereum:${USDC_BASE}@8453/transfer?address=${EOA}&uint256=1500000`);
  const pay = row(r, 'payment');
  check('an EIP-681 USDC transfer on Base resolves recipient, token and amount: "Pay 1.5 USDC to 0x1111…1111 on Base"', r.ok && r.input.address === EOA && r.input.token === USDC_BASE && /^Pay 1\.5 USDC to 0x1111…1111 on Base \(token USDC 0x8335…2913, a token Leeway knows\)\.$/.test(pay?.text), pay?.text);
  check('… the recipient is checked (plain wallet on Base only, no reports), not the token', /plain wallet \(no contract code\) on Base\.$/.test(row(r, 'type')?.text) && row(r, 'reputation')?.tone === 'good' && r.title === 'No flags found', JSON.stringify(r.rows));
  check('… it never says "safe"', !/\bsafe\b/i.test(JSON.stringify(r)));
}
{
  const r = await checkAddress(ctx, `ethereum:${EOA}@8453?value=2.5e16`);
  check('a native EIP-681 payment: "Pay 0.025 ETH to 0x1111…1111 on Base"', /^Pay 0\.025 ETH to 0x1111…1111 on Base\.$/.test(row(r, 'payment')?.text), row(r, 'payment')?.text);
  const r2 = await checkAddress(ctx, `ethereum:${UNKNOWN_TOKEN}@8453/transfer?address=${EOA}&uint256=5`);
  check('a link whose token is not an ERC-20 Guard can read → Review carefully, saying so', r2.tone === 'warn' && row(r2, 'payment')?.tone === 'warn' && /could not read 0x7777…7777 as an ERC-20 token on Base/.test(row(r2, 'payment').text), JSON.stringify(row(r2, 'payment')));
}
{
  const memory = [{ address: USED, lastUsed: 1, count: 3 }];
  const twin = await checkAddress(ctx, TWIN, { memory });
  check('a look-alike of an address used through Guard → red, naming both; the summary names address poisoning', /address-poisoning/.test(twin.summary) && twin.tone === 'bad' && row(twin, 'lookalike')?.tone === 'bad' && /^Look-alike address: .* looks like .* you used before, but it is a different address\.$/.test(row(twin, 'lookalike').text), JSON.stringify(row(twin, 'lookalike')));
  const suf = await checkAddress(ctx, SUFFIX, { memory });
  check('the same last 4 characters only → Review carefully', suf.tone === 'warn' && row(suf, 'lookalike')?.tone === 'warn', JSON.stringify(row(suf, 'lookalike')));
  const known = await checkAddress(ctx, USED, { memory });
  check('an address used before → named with its count', /You have used 0x1a2b…9f0e 3 times before/.test(row(known, 'lookalike')?.text), row(known, 'lookalike')?.text);
  const cold = await checkAddress(ctx, EOA, { memory: [] });
  check('no remembered addresses yet → says the check starts once requests are continued (not a pass)', row(cold, 'lookalike')?.tone === 'neutral' && /remembers no addresses yet/.test(row(cold, 'lookalike').text));
}
{
  const r = await checkAddress(ctx, CONTRACT);
  check(`an address with code → "a contract on Ethereum and Base" (no chain named: probes ${PROBE_CHAINS.join(', ')})`, /^A contract on Ethereum and Base\.$/.test(row(r, 'type')?.text), row(r, 'type')?.text);
  const d = await checkAddress(ctx, `base:${DELEGATED}`);
  check('an EIP-7702 delegated wallet → Review carefully, naming the delegate', d.tone === 'warn' && /delegated with EIP-7702 on Base: its calls run the code of 0x63c0…e32b \(MetaMask/.test(row(d, 'type')?.text), row(d, 'type')?.text);
  const f = await checkAddress(ctx, FLAGGED);
  check('GoPlus reports → red with the report names', f.tone === 'bad' && /GoPlus reports: phishing activities, stealing attack\./.test(row(f, 'reputation')?.text), row(f, 'reputation')?.text);
}
{
  const before = requests.length;
  const r = await checkAddress(ctx, `eip155:100:${EOA}`);
  check('a chain Guard does not read (Gnosis) → no code request for it, said in the row', /Guard does not read Gnosis/.test(row(r, 'type')?.text) && !requests.slice(before).some((u) => u.includes('publicnode')), row(r, 'type')?.text);
}
{
  netDown = true;
  const r = await checkAddress(ctx, EOA, { memory: [{ address: USED, lastUsed: 1, count: 1 }] });
  netDown = false;
  check('network down: "Partly checked", neutral, never "No flags found"', r.ok && r.title === 'Partly checked' && r.tone === 'neutral' && /could not be reached/.test(row(r, 'reputation')?.text) && /did not answer/.test(row(r, 'type')?.text), JSON.stringify(r));
  netDown = true;
  const s = await checkAddress(ctx, SANCTIONED);
  netDown = false;
  check('network down: a sanctioned address is still red (the lists are local)', s.tone === 'bad' && row(s, 'lists')?.tone === 'bad');
}
{
  const u = await checkAddress(ctx, 'https://api.example/paid');
  const j = await checkAddress(ctx, 'not an address');
  check('a URL or junk → no check, a plain sentence (the URL points to the Mini App)', u.ok === false && /Mini App/.test(u.error) && j.ok === false && /Not an address/.test(j.error));
}

/* ---------------- 3. the popup ---------------- */
console.log('3. popup');
const POPUP_HTML = fs.readFileSync(path.join(ext, 'popup.html'), 'utf8');
let run = 0;
async function openPopup() {
  globalThis.document = parseDocument(POPUP_HTML);
  const mod = await import(`${pathToFileURL(path.join(ext, 'popup.js')).href}?run=${++run}`);
  await mod.ready;
  return globalThis.document;
}
const $ = (id) => globalThis.document.getElementById(id);
{
  store.recipients = [{ address: USED, lastUsed: 1, count: 2 }];
  store.history = [{ at: Date.now() - 5000, site: 'https://app.example', verdict: 'DO_NOT_SIGN', method: 'approve(address,uint256)' }];
  store.stats = { checked: 3, warned: 1, blocked: 1, failed: 0 };
  const before = requests.length;
  await openPopup();
  check('opening the popup makes no request', requests.length === before, requests.slice(before).join(' '));
  check('status: "Checking every site", the lists line from listStatus (name, count, date)', $('statusText').textContent === 'Checking every site' && /^OFAC SDN · 127 addresses · dated 2026-12-18/.test($('listsText').textContent), `${$('statusText').textContent} | ${$('listsText').textContent}`);
  check('memory line keeps its text (e2e reads it): "Remembered addresses: 1"', $('memText').textContent === 'Remembered addresses: 1');
  check('the version line comes from the manifest (no hard-coded fallback version)', $('version').textContent === `v${manifestVersion} · local · no account` && !/v\d/.test(parseDocument(POPUP_HTML).getElementById('version').textContent));
  check('counters and the last check render', $('checked').textContent === '3' && $('history').children.length === 1 && /Do not sign/.test($('history').textContent));
  check('the tools slot exists for later pages and is hidden while empty', $('tools')?.tagName === 'NAV' && $('tools').hidden);
  const links = Object.fromEntries(['linkBot', 'linkApp', 'linkDocs', 'linkWelcome'].map((id) => [id, $(id)?.href]));
  check('links: the bot, the Mini App Check, the docs, the welcome page', links.linkBot === 'https://t.me/LeewayProBot' && links.linkApp === 'https://t.me/LeewayProBot/app?startapp=check' && links.linkDocs === 'https://leeway.icu/docs.html#guard' && links.linkWelcome === 'welcome.html', JSON.stringify(links));
  check('every link to another site opens in a new tab with rel=noopener', globalThis.document.root.all((n) => n.tagName === 'A' && /^https:/.test(n.href)).every((a) => a.getAttribute('target') === '_blank' && /noopener/.test(a.getAttribute('rel') || '')));

  $('checkInput').value = SANCTIONED;
  await $('checkInput').fire('input');
  check('typing an address: the hint names it, still no request', /^Address 0x0330…e54a/.test($('checkHint').textContent) && requests.length === before, $('checkHint').textContent);
  const ev = { defaultPrevented: false };
  await $('check').fire('submit', { preventDefault() { ev.defaultPrevented = true; } });
  check('pressing Check runs the check in the background: requests start only now', requests.length > before && ev.defaultPrevented);
  const res = $('checkResult');
  const bad = res.all((n) => n.tagName === 'LI' && /\bt-bad\b/.test(n.className) && n.getAttribute('data-key') === 'lists')[0];
  check('a sanctioned address in the box → a red row with the list name and date', !res.hidden && /\bt-bad\b/.test(res.className) && bad && /OFAC SDN list \(dated 2026-12-18\)/.test(bad.textContent), res.textContent);
  check('the button is usable again afterwards', !$('checkGo').disabled && $('checkGo').textContent === 'Check');

  $('checkInput').value = `ethereum:${USDC_BASE}@8453/transfer?address=${EOA}&uint256=1500000`;
  await $('check').fire('submit', { preventDefault() {} });
  check('a pasted EIP-681 link → the result names the recipient and the token', /Pay 1\.5 USDC to 0x1111…1111 on Base/.test(res.textContent) && res.all((n) => n.tagName === 'CODE')[0]?.textContent === EOA, res.textContent);

  $('checkInput').value = 'hello';
  await $('check').fire('submit', { preventDefault() {} });
  check('junk → a plain sentence, no crash', /Not an address/.test(res.textContent));

  store.enabled = false;
  await openPopup();
  check('turned off → the status says requests go straight to the wallet', $('status').classList.contains('off') && /^Off/.test($('statusText').textContent));
  store.enabled = true;
  store.paused = ['app.example'];
  await openPopup();
  check('paused on this site → "Paused on app.example"', $('statusText').textContent === 'Paused on app.example' && $('pause').checked);
  delete store.paused;
}

/* ---------------- 4. who may ask ---------------- */
console.log('4. the check message');
{
  const before = requests.length;
  const fromPage = await send({ type: 'check', text: EOA }, { id: 'guardtest', url: 'https://evil.example/', tab: { id: 7 } });
  const noUrl = await send({ type: 'check', text: EOA }, { id: 'guardtest' });
  check('a content script (web page sender) is refused, without a request', fromPage?.error && !fromPage.rows && noUrl?.error && requests.length === before, JSON.stringify(fromPage));
  const welcome = await send({ type: 'check', text: TWIN }, { id: 'guardtest', url: `${BASE_URL}welcome.html`, tab: { id: 8 } });
  check('Guard\'s own page in a tab may ask; the remembered addresses are used', welcome?.ok && row(welcome, 'lookalike')?.tone === 'bad');
}

/* ---------------- 5. first run ---------------- */
console.log('5. welcome page');
{
  check('the background registers an onInstalled listener for the welcome page', installed.length >= 2);
  created.length = 0;
  for (const reason of ['update', 'chrome_update', 'browser_update', 'shared_module_update']) for (const f of installed) await f({ reason, previousVersion: '0.4.2' });
  check('an update (extension or browser) opens nothing', created.length === 0, JSON.stringify(created));
  for (const f of installed) await f({ reason: 'install' });
  check('a fresh install opens welcome.html once, as an extension page', created.length === 1 && created[0].url === `${BASE_URL}welcome.html`, JSON.stringify(created));

  const html = fs.readFileSync(path.join(ext, 'welcome.html'), 'utf8');
  const doc = parseDocument(html);
  const text = doc.root.textContent.replace(/\s+/g, ' ');
  check('it says what Guard does and never does: no account, never signs, no tracking, no Leeway server', ['What Guard does', 'What Guard never does', 'No account', 'Never signs or sends', 'No tracking', 'No Leeway server'].every((s) => text.includes(s)));
  const hrefs = doc.root.all((n) => n.tagName === 'A').map((a) => a.href);
  check('"Try it live" links the WP-4 demo page (leeway.icu/guard/try.html) and Sign or Don\'t', doc.getElementById('tryLive')?.href === 'https://leeway.icu/guard/try.html' && hrefs.includes('https://leeway.icu/sign-or-dont.html'));
  check('the example cards are marked as examples', doc.root.all((n) => n.tagName === 'FIGURE').length === 3 && doc.root.all((n) => n.tagName === 'FIGCAPTION').every((c) => c.textContent === 'Example'));
  check('claims: no "protects", "blocks", "guarantee" (except "cannot guarantee")', !/protects|\bblocks?\b|guarantees/i.test(text.replace('cannot guarantee', '')));
  check('accessibility: lang, a skip link to main, one h1, every figure labelled', /<html lang="en">/.test(html) && doc.getElementById('main')?.tagName === 'MAIN' && doc.root.all((n) => n.tagName === 'H1').length === 1 && doc.root.all((n) => n.tagName === 'FIGURE').every((f) => f.getAttribute('aria-label')));

  globalThis.document = doc;
  await import(`${pathToFileURL(path.join(ext, 'welcome.js')).href}?run=chrome`);
  check('Chrome: the version line and the puzzle-piece pin text', doc.getElementById('version').textContent === `v${manifestVersion} · local · no account` && /puzzle-piece/.test(doc.getElementById('pinHow').textContent));
  const ffDoc = parseDocument(html);
  globalThis.document = ffDoc;
  const getURL = chrome.runtime.getURL;
  chrome.runtime.getURL = (p) => `moz-extension://4b2c/${p}`;
  await import(`${pathToFileURL(path.join(ext, 'welcome.js')).href}?run=firefox`);
  chrome.runtime.getURL = getURL;
  check('Firefox: the pin text says "Pin to Toolbar"', /Pin to Toolbar/.test(ffDoc.getElementById('pinHow').textContent));
}

/* ---------------- 6. survey card ---------------- */
console.log('6. survey card');
{
  for (const k of ['surveyDismissedVersion', 'newsSeenVersion']) delete store[k];
  manifestVersion = '0.4.2'; // has a "What's new" line
  await openPopup();
  check('first open: the card shows the survey link and this version\'s news', !$('survey').hidden && !$('surveyLink').hidden && !$('surveyNew').hidden);
  await $('surveyClose').fire('click');
  check('dismissed: hidden at once, stored', $('survey').hidden && store.surveyDismissedVersion === '0.4.2');
  await openPopup();
  check('reopened, same version: hidden', $('survey').hidden);
  manifestVersion = '0.4.9'; // a new version without news
  await openPopup();
  check('a new version: the survey is not asked again (shown once only)', $('survey').hidden);
  store.surveyDismissedVersion = '0.4.1'; delete store.newsSeenVersion;
  manifestVersion = '0.4.2';
  await openPopup();
  check('a version with news after the survey was dismissed: only the news line, no survey link', !$('survey').hidden && !$('surveyNew').hidden && $('surveyLink').hidden && $('surveyTitle').hidden);
  await $('surveyClose').fire('click');
  await openPopup();
  check('… once dismissed, the news line does not come back for that version', $('survey').hidden);
}

/* ---------------- 7. packaging ---------------- */
console.log('7. packaging');
{
  const pack = fs.readFileSync(path.join(ext, 'scripts', 'pack.mjs'), 'utf8');
  check('pack.mjs ships welcome.html/.css/.js and fonts/', ['welcome.html', 'welcome.css', 'welcome.js', "'fonts'"].every((s) => pack.includes(s)));
  for (const page of ['popup.html', 'welcome.html']) {
    const html = fs.readFileSync(path.join(ext, page), 'utf8');
    const refs = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    check(`${page} loads only packed local files (${refs.join(', ')})`, refs.every((r) => !/^(https?:)?\/\//.test(r) && fs.existsSync(path.join(ext, r))));
  }
  const css = ['popup.css', 'welcome.css', 'fonts/fonts.css'].map((f) => fs.readFileSync(path.join(ext, f), 'utf8')).join('\n');
  check('no remote fonts or imports in the stylesheets', !/url\(\s*["']?(https?:)?\/\//.test(css) && !/@import/.test(css));
  check('the bundled fonts carry their licence', fs.existsSync(path.join(ext, 'fonts', 'OFL-instrument-sans.txt')) && fs.existsSync(path.join(ext, 'fonts', 'OFL-jetbrains-mono.txt')));
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  check('the manifest asks for no new permission (storage, contextMenus, activeTab)', JSON.stringify(m.permissions) === '["storage","contextMenus","activeTab"]' && m.host_permissions.length === 5);
  for (const f of ['popup.js', 'welcome.js', 'lib/address-check.js', 'lib/check-hint.js']) check(`${f} writes no raw HTML`, !/\.innerHTML\s*=|insertAdjacentHTML|document\.write\s*\(/.test(fs.readFileSync(path.join(ext, f), 'utf8')));
}

console.log(`\n${failed ? `${failed} FAILED` : 'all passed'} (${passed} passed)`);
process.exit(failed ? 1 : 0);
