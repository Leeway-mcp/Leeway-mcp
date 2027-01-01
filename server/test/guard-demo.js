// Leeway Guard live demo (site/guard/try/) and the Guard landing (site/guard/): offline, no browser, no network.
//   1. the cases: the six the demo promises (normal transfer, unlimited approval, Permit2 permit, look-alike address,
//      OFAC-listed address, x402 payment signature), their addresses (the listed one is on Guard's bundled list, the
//      look-alike shares the first and last four characters, nobody else is listed)
//   2. each request's payload is what Guard's inject.js hands the background for it (inject.js itself, in a VM)
//   3. each case through extension/background.js with its recorded tape gives the verdict the page shows, and the site
//      copy (site/js/guard/) gives the same result field for field. x402: Do not sign once Guard decodes EIP-3009
//      payment signatures (extension/lib/eip3009.js, Guard WP-2), Review carefully before. The label the page shows
//      (expectFor) is the replay's own verdict without Guard, `expect` for a build that answers the ping, and Review
//      carefully for an older build; recorded prices, so no card says it could not price
//   4. the demo page: CSP (connect-src 'self'), no third-party script or style, the fake wallet never touches
//      window.ethereum, never asks other wallets to announce, makes no request; text set with textContent only; every
//      element the script uses exists; the "is Guard installed?" ping is answered on leeway.icu only (content.js),
//      inject.js sets no global marker, and the copy says plainly that a site can still tell a wallet is wrapped; the
//      replay is labelled as one
//   5. both pages: claims words (no "blocks", "protects", "guarantees"; "safe" only as the verdict "Looks safe"), no
//      version numbers to go stale (except the one that says which build answers the ping), store links the same as the homepage's, every local link and image exists, the
//      sitemap and the links from the homepages and Sign or Don't?
// The browser run with the extension loaded is extension/test/demo-page.test.mjs.
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
// extension/background.js runs in this realm and calls crypto.getRandomValues: Node 18 has no global crypto
if (!globalThis.crypto) globalThis.crypto = webcrypto;
if (typeof globalThis.CustomEvent !== 'function') { class CustomEvent extends Event { #detail; constructor(type, init = {}) { super(type, init); this.#detail = init?.detail ?? null; } get detail() { return this.#detail; } } Object.defineProperty(globalThis, 'CustomEvent', { value: CustomEvent, writable: true, configurable: true }); }

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const siteDir = path.join(root, 'site');
const extDir = path.join(root, 'extension');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 600); console.log(`${cond ? '✓' : '✕'} ${name}${x && !cond ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };
const group = (name) => console.log(`\n${name}`);
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : typeof x === 'bigint' ? `${x}n` : x));
const lc = (s) => String(s ?? '').toLowerCase();
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

/* load the site modules from a temporary copy with {"type":"module"}, so Node runs the exact bytes the site serves */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-guard-demo-'));
fs.cpSync(path.join(siteDir, 'js', 'guard'), path.join(tmp, 'guard'), { recursive: true });
for (const f of ['guard-demo-cases.js', 'sod-cases.js', 'sod-replay.js']) fs.copyFileSync(path.join(siteDir, 'js', f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
const D = await import(pathToFileURL(path.join(tmp, 'guard-demo-cases.js')).href);
const R = await import(pathToFileURL(path.join(tmp, 'sod-replay.js')).href);
const { SANCTIONS } = await import(pathToFileURL(path.join(extDir, 'lib', 'sanctions-list.js')).href);
const { CASES } = D;
const has3009 = fs.existsSync(path.join(extDir, 'lib', 'eip3009.js'));
const siteHas3009 = fs.existsSync(path.join(siteDir, 'js', 'guard', 'lib', 'eip3009.js'));
const expected = (c, x402 = has3009) => (c.expectWithoutX402 && !x402 ? c.expectWithoutX402 : c.expect);

/* 1. the cases */
group('1. the cases');
check('the six cases the demo promises, in order: transfer, approve, permit2, lookalike, sanctioned, x402', CASES.map((c) => c.id).join() === 'transfer,approve,permit2,lookalike,sanctioned,x402');
check('each case has a title, a short name, what it asks, what Guard shows and an expected verdict', CASES.every((c) => c.title && c.short && c.ask && c.shows && ['SAFE_TO_SIGN', 'REVIEW', 'DO_NOT_SIGN', 'WILL_REVERT'].includes(c.expect)));
const listed = new Set(SANCTIONS.addresses.map(lc));
check(`the listed address is on the OFAC SDN list Guard bundles (${SANCTIONS.list}, ${SANCTIONS.list_date})`, listed.has(lc(D.SANCTIONED)));
check('no other address of the demo is listed', [D.DEMO_ACCOUNT, D.FRIEND, D.LOOKALIKE, D.SPENDER, D.BURN].every((a) => !listed.has(lc(a))));
check('the look-alike shares the first 4 and last 4 hex characters with the friend, and is a different address', lc(D.LOOKALIKE).slice(2, 6) === lc(D.FRIEND).slice(2, 6) && lc(D.LOOKALIKE).slice(-4) === lc(D.FRIEND).slice(-4) && lc(D.LOOKALIKE) !== lc(D.FRIEND));
check('the x402 payment pays 0x…dEaD (a burn address in the payee checks Guard WP-2 ports) and the look-alike case says to run the transfer first', lc(D.BURN) === '0x000000000000000000000000000000000000dead' && CASES.find((c) => c.id === 'lookalike').needs === 'transfer');
{
  const x = CASES.find((c) => c.id === 'x402');
  check('the x402 case has the text of a Guard build without EIP-3009 decoding too (Review carefully, never Looks safe) and the line that newer builds say Do not sign', x.expectWithoutX402 === 'REVIEW' && /^Review carefully/.test(x.showsOlder) && /never Looks safe/.test(x.showsOlder) && /Newer Guard builds say Do not sign/.test(x.older));
  const t = CASES.find((c) => c.id === 'transfer');
  check('the transfer says "live Base state" only live; its replay text says recorded Base state', /live Base state/.test(t.shows) && /recorded Base state/.test(t.showsReplay) && !/live/.test(t.showsReplay));
}

/* 2. payloads, against inject.js */
group('2. the payload is what inject.js sends');
async function injectPayload(built) {
  let captured = null;
  const sandbox = {
    location: { host: built.origin, hostname: built.origin }, crypto: globalThis.crypto ?? webcrypto, MessageChannel, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON, structuredClone,
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: () => 0, clearInterval: () => {},
    CustomEvent, MessageEvent,
  };
  const ls = {};
  Object.assign(sandbox, { addEventListener: (t, fn) => (ls[t] ||= new Set()).add(fn), removeEventListener: (t, fn) => ls[t]?.delete(fn), dispatchEvent: (e) => { for (const fn of [...(ls[e.type] || [])]) fn(e); return true; } });
  sandbox.window = sandbox;
  sandbox.addEventListener('leeway-guard:main', (ev) => {
    const port = ev.ports[0];
    port.onmessage = (e) => { if (e.data?.type === 'check') { captured = e.data.payload; port.postMessage({ id: e.data.id, decision: 'reject' }); } };
    port.postMessage({ type: 'ack' });
    sandbox.dispatchEvent(new CustomEvent('leeway-guard:ext', { detail: 'port' }));
  });
  vm.createContext(sandbox);
  vm.runInContext(read(extDir, 'inject.js'), sandbox);
  // the demo's way: an EIP-6963 announcement, never window.ethereum
  const provider = { async request({ method }) { if (method === 'eth_chainId') return D.CHAIN_ID; if (method === 'eth_accounts') return [D.DEMO_ACCOUNT]; return '0xok'; } };
  sandbox.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: 'x', name: 'Leeway demo wallet (no funds)', icon: 'data:,', rdns: 'icu.leeway.demo' }, provider }) }));
  await new Promise((r) => setTimeout(r, 15));
  await provider.request(structuredClone(built.request)).catch(() => {});
  return { captured, ethereum: sandbox.window.ethereum };
}
const NOW = Math.floor(Date.now() / 1000);
const built = Object.fromEntries(CASES.map((c) => [c.id, D.buildCase(c, NOW)]));
{
  const bad = [];
  let touched = false;
  for (const c of CASES) {
    const { captured, ethereum } = await injectPayload(built[c.id]);
    if (ethereum !== undefined) touched = true;
    if (!captured || canon(captured) !== canon(built[c.id].payload)) bad.push(`${c.id}: inject ${canon(captured).slice(0, 200)} vs page ${canon(built[c.id].payload).slice(0, 200)}`);
  }
  check(`all ${CASES.length} payloads equal the one inject.js builds for the request sent to an EIP-6963 provider`, bad.length === 0, bad.slice(0, 2).join(' || '));
  check('… and window.ethereum stays undefined throughout', !touched);
}

/* 3. verdicts */
group('3. verdicts: extension/background.js and the site copy');
const ext = await R.bootGuard(() => import(pathToFileURL(path.join(extDir, 'background.js')).href));
const site = await R.bootGuard(() => import(pathToFileURL(path.join(tmp, 'guard', 'background.js')).href));
for (const c of CASES) {
  const a = await ext.analyze(built[c.id]);
  const b = await site.analyze(built[c.id]);
  const want = expected(c);
  check(`${c.id}: extension says ${a.verdict}${a.verdict === want ? '' : ` (the page shows ${want})`}; the site copy agrees field for field`, a.verdict === want && canon(a) === canon(b) && !a.error, a.error || (canon(a) !== canon(b) ? 'site copy differs' : `${a.verdict} · ${a.summary ?? ''}`));
}
{
  // the recorded network answers what Guard asks: nothing falls back to "simulation unavailable"
  const net = [];
  for (const c of CASES) { const r = await ext.analyze(built[c.id]); if (r.warnings?.some((w) => /simulation unavailable|could not simulate/i.test(w.message))) net.push(c.id); }
  check('no case falls back to "simulation unavailable"', net.length === 0, net.join(', '));
  const t = await ext.analyze(built.transfer);
  check('the transfer from the empty demo account: Will fail for insufficient funds, and the 0.01 ETH that would leave is still listed', t.verdict === 'WILL_REVERT' && /insufficient funds/.test(t.warnings?.[0]?.message ?? '') && t.asset_changes?.some((x) => x.direction === 'out' && x.amount === '0.01' && x.symbol === 'ETH'));
  const s = await ext.analyze(built.sanctioned);
  check('the listed recipient: Do not sign naming the OFAC SDN list and its date', s.verdict === 'DO_NOT_SIGN' && s.warnings?.some((w) => w.message.includes(`OFAC SDN list (dated ${SANCTIONS.list_date})`)));
  const l = await ext.analyze(built.lookalike);
  check('the look-alike: Do not sign with the look-alike warning first', l.verdict === 'DO_NOT_SIGN' && /^Look-alike address/.test(l.warnings?.[0]?.message ?? ''));
  const unknown = await ext.analyze({ ...built.lookalike, recipients: [] });
  check('… and without the remembered friend there is nothing to compare: no look-alike line (why the page asks to run the transfer first)', !unknown.warnings?.some((w) => /^Look-alike/.test(w.message)));
  const priced = [];
  for (const c of CASES) { const r = await ext.analyze(built[c.id]); if (r.warnings?.some((w) => /could not price/i.test(w.message))) priced.push(c.id); }
  check('recorded prices: no card says it could not price', priced.length === 0, priced.join(', '));
  console.log(`  note: x402 ${has3009 ? 'is decoded by this Guard (extension/lib/eip3009.js)' : 'is not decoded by this Guard yet (no extension/lib/eip3009.js, Guard WP-2): checked against Review carefully'}; the site copy ${siteHas3009 ? 'decodes it' : 'does not yet'}`);
}

/* 3b. the label the page shows before a case runs (expectFor) never disagrees with the card */
group('3b. the label on each case');
{
  const bad = [];
  for (const c of CASES) {
    const s = (await site.analyze(built[c.id])).verdict;
    const e = D.expectFor(c, { replay: c.expectWithoutX402 ? s : null });
    if (e.verdict !== s) bad.push(`${c.id}: label ${e.verdict}, replay card ${s}`);
    if (![c.expect, c.expectWithoutX402].includes(s)) bad.push(`${c.id}: the site copy says ${s}, neither label the page has`);
  }
  check('without Guard: every label is the verdict of the replay card below it (site/js/guard/)', bad.length === 0, bad.join('; '));
  const x = CASES.find((c) => c.id === 'x402');
  check('an older Guard build (wraps the demo wallet, no ping): the x402 label is Review carefully, with the line that newer builds say Do not sign', D.expectFor(x, { via: 'wrap' }).verdict === 'REVIEW' && /Newer Guard builds/.test(D.expectFor(x, { via: 'wrap' }).older));
  check('every other case has the same label for every Guard build and for the replay', CASES.filter((c) => !c.expectWithoutX402).every((c) => ['ping', 'wrap'].every((via) => D.expectFor(c, { via }).verdict === c.expect) && D.expectFor(c, {}).verdict === c.expect));
  const ping = D.expectFor(x, { via: 'ping' }).verdict;
  const extX = (await ext.analyze(built.x402)).verdict;
  if (has3009) check('a Guard build that answers the ping (this extension/): the x402 label is the verdict its card shows', ping === extX, `${ping} vs ${extX}`);
  else console.log(`  note: the x402 label for a build that answers the ping is ${ping}; this extension/ has the ping but no x402 check yet (${extX}): merge Guard WP-2 before WP-4 and ship them in one build`);
}

/* 4. the demo page */
group('4. the demo page');
const tryHtml = read(siteDir, 'guard', 'try', 'index.html');
const landing = read(siteDir, 'guard', 'index.html');
const js = read(siteDir, 'js', 'guard-demo.js');
const casesJs = read(siteDir, 'js', 'guard-demo-cases.js');
const css = read(siteDir, 'guard', 'guard.css');
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
for (const [name, html] of [['guard/try/index.html', tryHtml], ['guard/index.html', landing]]) {
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
  check(`${name}: CSP is the site's strict one (connect-src 'self', no inline script or style, no other origin)`, csp === CSP, csp);
  const thirdParty = [...html.matchAll(/<(?:script|img)\b[^>]*src="([^"]+)"|<link\b[^>]*rel="(?:stylesheet|preconnect|preload|icon)"[^>]*href="([^"]+)"/g)].map((m) => m[1] || m[2]).filter((u) => /^(https?:)?\/\//.test(u));
  check(`${name}: no script, stylesheet, font, image or icon from another origin; no inline script or style attribute`, thirdParty.length === 0 && !/\sstyle="/.test(html) && !/<script(?![^>]*\bsrc=)[^>]*>/.test(html), thirdParty.join(', '));
  check(`${name}: loads consent.js before analytics.js and offers Cookie settings and Feedback (site ops rule)`, html.indexOf('/js/consent.js') > 0 && html.indexOf('/js/consent.js') < html.indexOf('/js/analytics.js') && /data-consent-open/.test(html) && /data-feedback/.test(html));
}
check('guard.css loads nothing from another origin', !/url\(\s*["']?(https?:)?\/\//.test(css) && !/@import/.test(css));
const code = (s) => s.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''); // comments may name what the code must never do
check('the fake wallet never reads or writes window.ethereum and never asks other wallets to announce themselves', !/\bethereum\b/.test(code(js)) && !/eip6963:requestProvider/.test(js) && /eip6963:announceProvider/.test(js));
check('the page script makes no request (no fetch, XMLHttpRequest, WebSocket, sendBeacon, postMessage, EventSource) and opens nothing', !/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|postMessage|EventSource|window\.open|location\s*=|location\.href\s*=/.test(code(js + casesJs)));
const importsOf = (src) => [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm)].map((m) => m[1] || m[2]);
check('guard-demo.js imports only guard-demo-cases.js and (lazily) sod-replay.js; the cases import only sod-cases.js', importsOf(js).sort().join() === './guard-demo-cases.js,./sod-replay.js' && importsOf(casesJs).join() === './sod-cases.js', `${importsOf(js)} · ${importsOf(casesJs)}`);
check('the fake wallet answers only the chain id, the demo account and made-up hashes and signatures (random bytes), and refuses the rest with 4200', /case 'eth_chainId'/.test(js) && /case 'eth_sendTransaction': return randomHex\(32\)/.test(js) && /case 'eth_signTypedData_v4': return randomHex\(65\)/.test(js) && /code: 4200/.test(js) && !/eth_sign'|personal_sign/.test(js));
check('the provider is announced unfrozen (Guard leaves a frozen provider untouched)', /Object\.freeze\(\{ info: INFO, provider \}\)/.test(js) && !/Object\.freeze\(provider\)/.test(js));
check('text is set with textContent only (no innerHTML, outerHTML, insertAdjacentHTML or document.write)', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js + casesJs));
{
  const ids = [...js.matchAll(/\$\('([a-zA-Z0-9-]+)'\)/g)].map((m) => m[1]);
  const missing = [...new Set(ids)].filter((id) => !tryHtml.includes(`id="${id}"`));
  check(`every element the script uses exists in the page (${new Set(ids).size} ids)`, missing.length === 0, missing.join(', '));
}
check('the page shows the demo account the cases use', tryHtml.includes(`id="demoAccount">${D.DEMO_ACCOUNT}<`));
{
  const content = read(extDir, 'content.js');
  const labels = (src) => Object.fromEntries([...src.matchAll(/(SAFE_TO_SIGN|REVIEW|DO_NOT_SIGN|WILL_REVERT|ERROR): \['(\w+)', '([^']+)', '([^']+)'\]/g)].map((m) => [m[1], m.slice(2)]));
  check('verdict labels and lines are the overlay\'s (extension/content.js VERDICT)', canon(labels(js)) === canon(labels(content)) && Object.keys(labels(js)).length === 5, canon(labels(js)));
  check('content.js answers the ping only when location.hostname is exactly leeway.icu', /if \(location\.hostname === 'leeway\.icu'\) \{\s*window\.addEventListener\('leeway-guard:ping'/.test(content) && (content.match(/leeway-guard:ping/g) || []).length === 2);
  const inject = read(extDir, 'inject.js');
  check('inject.js sets no global marker (no __leewayGuard property)', !/defineProperty\(window, '__leewayGuard'|window\.__leewayGuard\s*=/.test(inject));
  check('the code comments do not claim Guard is invisible: inject.js and content.js say a page can still notice the wrapped provider', /page can notice that its provider was wrapped/.test(inject) && /a page can still notice that its wallet provider is wrapped/.test(content) && !/No page-readable marker|nothing to\s+read/.test(inject + content));
}
check('the demo page says the ping only means Guard does not announce itself, that a site can tell its wallet is wrapped, and which build answers it', /Guard does not announce itself/.test(tryHtml) && /a page can tell that its wallet connection is wrapped/.test(tryHtml) && /From the next Guard build \(after 0\.4\.5\)/.test(tryHtml) && !/Only leeway\.icu can ask|Guard answers no other site/.test(tryHtml));
check('the landing lists that Guard does not hide from sites and does not run inside iframes', /It does not hide from sites/.test(landing) && /It does not run inside iframes/.test(landing));
check('the demo page names where Guard sends the requests ("The page sends nothing"; PublicNode and GoPlus)', /The page sends nothing/.test(tryHtml) && /PublicNode/.test(tryHtml) && /GoPlus/.test(tryHtml) && !/Nothing leaves the page/.test(tryHtml));
check('Clear is described as it behaves: it deletes the remembered addresses; removing the extension deletes everything', /<em>Clear<\/em> next to Remembered addresses in the popup deletes that list; removing the extension deletes everything/.test(landing));
check('the replay is labelled as one: status lines, the note, the card header tag and footer, and each case\'s tag', (js.match(/Replay: Leeway Guard is/g) || []).length === 2 && /text: 'Replay' \}/.test(js) && /'Replay: Guard\\'s own code/.test(js) && /`Replay: Guard's code says/.test(js) && /'Replay · recorded network answers'/.test(js) && /shows a replay/.test(tryHtml));
check('no overreach in the copy: no "on any site", no "sees the request first", no "each transaction and signature request"', ![landing, tryHtml].some((h) => /provider, on any site|sees the request first|each transaction and signature request|checks each wallet request/.test(h)));

/* 5. both pages: claims and links */
group('5. claims and links');
const textOf = (html) => html.replace(/<head>[\s\S]*?<\/head>/, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');
const metaOf = (html) => [...html.matchAll(/<meta\b[^>]*(?:name|property)="(?:description|og:[a-z]+)"[^>]*content="([^"]*)"/g)].map((m) => m[1]).join(' ') + ' ' + (html.match(/<title>([^<]*)/)?.[1] ?? '');
const copy = (html) => `${textOf(html)} ${metaOf(html)} ${[...html.matchAll(/\balt="([^"]*)"/g)].map((m) => m[1]).join(' ')}`;
const caseText = CASES.map((c) => [c.title, c.short, c.ask, c.shows, c.showsReplay, c.showsOlder, c.older, c.after].filter(Boolean).join(' ')).join(' ');
const jsText = [...js.matchAll(/'([^'\n]{12,})'|`([^`\n]{12,})`/g)].map((m) => m[1] || m[2]).join(' ');
for (const [name, text] of [['guard/index.html', copy(landing)], ['guard/try/index.html', copy(tryHtml)], ['the demo cases and page script', `${caseText} ${jsText}`]]) {
  const bad = [];
  for (const [re, what] of [[/\bblock(?:s|ed|ing)?\b/i, 'blocks'], [/\bprotect(?:s|ed|ion|ing)?\b/i, 'protects'], [/\bguarantee(?:s|d)\b/i, 'guarantees'], [/\b(?:certified|audited|partner)\b/i, 'certified/audited/partner'], [/\bsecure(?:s|d)?\b/i, 'secures'], [/\bstops?\b/i, 'stops']]) {
    const m = text.match(re);
    if (m) bad.push(`${what}: "${text.slice(Math.max(0, m.index - 30), m.index + 30)}"`);
  }
  // "Safe" the multisig (a product name) is not a claim; any other "safe" must be the verdict "Looks safe"
  const safe = [...text.matchAll(/\bsafe(?:ly|ty)?\b/gi)].filter((m) => !/Looks $/i.test(text.slice(Math.max(0, m.index - 6), m.index)) && !/^Safe (?:and|execTransaction|multiSend)\b/.test(text.slice(m.index, m.index + 24)));
  if (safe.length) bad.push(`"safe" outside the verdict "Looks safe": "${text.slice(Math.max(0, safe[0].index - 30), safe[0].index + 30)}"`);
  check(`${name}: claims words (no "blocks", "protects", "guarantees", "certified", "audited", "partner", "secures", "stops"; "safe" only as "Looks safe")`, bad.length === 0, bad.join(' | '));
}
check('neither page names a version number (they go stale; the store listings carry the version), except "(after 0.4.5)" for the build that answers the ping', ![landing, tryHtml].some((h) => /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/.test(textOf(h).replace('(after 0.4.5)', ''))));
check('both pages have an og:image and twitter card that exist in site/assets', [landing, tryHtml].every((h) => /<meta property="og:image" content="https:\/\/leeway\.icu\/assets\/og-guard\.png" \/>/.test(h) && /twitter:card" content="summary_large_image"/.test(h)) && fs.existsSync(path.join(siteDir, 'assets', 'og-guard.png')));
check('llms.txt lists the Guard page and the demo', /\(https:\/\/leeway\.icu\/guard\/\)/.test(read(siteDir, 'llms.txt')) && /\(https:\/\/leeway\.icu\/guard\/try\/\)/.test(read(siteDir, 'llms.txt')));
check('"not a guarantee" is said on both pages (footer), and the landing lists what Guard does not do', [landing, tryHtml].every((h) => /second opinion, not a guarantee/.test(h)) && /What Guard does not do/.test(landing) && /It does not decide for you/.test(landing));
check('Edge: no link to an Edge Add-ons listing (none is live); both pages say how Edge installs it', ![landing, tryHtml].some((h) => /microsoftedge\.microsoft\.com/.test(h)) && [landing, tryHtml].every((h) => /Edge Add-ons listing is not live yet/.test(h)));
const home = read(siteDir, 'index.html');
const storeLinks = (h) => [...new Set([...h.matchAll(/href="(https:\/\/(?:chromewebstore\.google\.com|addons\.mozilla\.org)[^"]+)"/g)].map((m) => m[1]))].sort();
check('the store links are the homepage\'s (Chrome Web Store, Firefox Add-ons)', [landing, tryHtml].every((h) => canon(storeLinks(h)) === canon(storeLinks(home))) && storeLinks(home).length === 2, canon(storeLinks(landing)));
{
  // every local link, script, stylesheet and image of both pages exists in site/ (a directory means its index.html)
  const missing = [];
  for (const [name, html, base] of [['guard/index.html', landing, '/guard/'], ['guard/try/index.html', tryHtml, '/guard/try/']]) {
    for (const m of html.matchAll(/\b(?:href|src)="([^"#?]+)(?:[#?][^"]*)?"/g)) {
      const u = m[1];
      if (/^(?:https?:|mailto:|data:)/.test(u)) continue;
      const abs = u.startsWith('/') ? u : path.posix.join(base, u);
      const file = path.join(siteDir, ...abs.split('/').filter(Boolean), ...(abs.endsWith('/') ? ['index.html'] : []));
      if (!fs.existsSync(file)) missing.push(`${name}: ${u}`);
    }
  }
  check('every local link, script, stylesheet and image of both pages exists', missing.length === 0, missing.join(', '));
}
const sitemap = read(siteDir, 'sitemap.xml');
check('sitemap.xml lists /guard/ and /guard/try/', sitemap.includes('<loc>https://leeway.icu/guard/</loc>') && sitemap.includes('<loc>https://leeway.icu/guard/try/</loc>'));
check('canonical URLs: https://leeway.icu/guard/ and https://leeway.icu/guard/try/', landing.includes('<link rel="canonical" href="https://leeway.icu/guard/" />') && tryHtml.includes('<link rel="canonical" href="https://leeway.icu/guard/try/" />'));
const guardSection = home.split('<!-- ============ LEEWAY GUARD')[1]?.split('</section>')[0] ?? '';
check('the homepage\'s Guard section links the Guard page and the demo', /href="guard\/"/.test(guardSection) && /href="guard\/try\/"/.test(guardSection));
check('the Chinese and Korean homepages link the demo', ['zh', 'ko'].every((l) => read(siteDir, l, 'index.html').includes('href="../guard/try/"')));
const sod = read(siteDir, 'sign-or-dont.html');
check('Sign or Don\'t? links the Guard page in its nav and the demo next to each verdict, without calling its replay "Live"', /href="guard\/" class="legal-back"/.test(sod) && /<b>Try it live:<\/b> this verdict is a replay[^\n]*href="guard\/try\/"/.test(sod) && !/<b>Live:<\/b>/.test(sod));
check('the landing links the demo and the demo links the landing', /href="\/guard\/try\/"/.test(landing) && /href="\/guard\/"/.test(tryHtml));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} Guard demo checks passed`);
process.exit(failed ? 1 : 0);
