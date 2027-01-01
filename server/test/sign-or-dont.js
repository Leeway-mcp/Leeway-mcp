// Sign or Don't? (site/sign-or-dont.html): the quiz shows Leeway Guard's own verdicts. Offline, no browser.
//   1. site/js/guard/ is extension/background.js and extension/lib/*.js byte for byte (after the GENERATED line), and
//      nothing else; the page loads Guard only from there
//   2. for every case, the payload the page builds equals what Guard's inject.js hands the background for the same
//      wallet request (inject.js itself, run in a VM with a fake wallet)
//   3. every case through extension/background.js with its recorded tape gives the case's expected verdict, and the site
//      copy gives the same result, field for field
//   4. the daily rotation: the same five for a UTC day, at least two "Sign" and two "Don't sign", no repeated title,
//      every case in rotation over a year
//   5. the page: CSP (scripts, styles and fonts from this site only, connect-src 'self' for the opt-in pageview and the
//      feedback form only), no third-party URL, text set
//      with textContent only, every element the script uses exists, the overlay's verdict labels, the Guard version,
//      "live in Chrome and Firefox", the links from index.html and the sitemap entry
// The browser smoke test with screenshots is server/test/sign-or-dont-page.js.
import { webcrypto } from 'node:crypto'; // Node 18 has no global crypto
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
// extension/background.js runs in this realm and calls crypto.getRandomValues: Node 18 has no global crypto
if (!globalThis.crypto) globalThis.crypto = webcrypto;
if (typeof globalThis.CustomEvent !== 'function') { class CustomEvent extends Event { #detail; constructor(type, init = {}) { super(type, init); this.#detail = init?.detail ?? null; } get detail() { return this.#detail; } } Object.defineProperty(globalThis, 'CustomEvent', { value: CustomEvent, writable: true, configurable: true }); } // Node 18 has no global CustomEvent (Node 19+ has)

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const siteDir = path.join(root, 'site');
const extDir = path.join(root, 'extension');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 600); console.log(`${cond ? '✓' : '✕'} ${name}${x && !cond ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };
const group = (name) => console.log(`\n${name}`);
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : typeof x === 'bigint' ? `${x}n` : x));

/* 1. the copies */
group('1. Guard copies in the site');
const libFiles = fs.readdirSync(path.join(extDir, 'lib')).filter((f) => f.endsWith('.js')).sort();
const guardFiles = ['background.js', ...libFiles.map((f) => `lib/${f}`)];
const drift = guardFiles.filter((f) => {
  const site = path.join(siteDir, 'js', 'guard', f);
  return !fs.existsSync(site) || fs.readFileSync(site, 'utf8') !== `// GENERATED from extension/${f} by \`npm run sync-site\`. Do not edit here.\n` + fs.readFileSync(path.join(extDir, f), 'utf8');
});
check(`site/js/guard/ holds extension/background.js and all ${libFiles.length} lib modules byte for byte`, drift.length === 0, drift.join(', '));
const siteGuard = [];
const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name), `${rel}${e.name}/`); else siteGuard.push(`${rel}${e.name}`); } };
walk(path.join(siteDir, 'js', 'guard'));
check('… and nothing else', siteGuard.sort().join() === [...guardFiles].sort().join(), siteGuard.filter((f) => !guardFiles.includes(f)).join(', '));
const importsOf = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm)].map((m) => m[1] || m[2]);
check('the page script imports only sod-cases.js and (lazily) sod-replay.js', importsOf(path.join(siteDir, 'js', 'sign-or-dont.js')).sort().join() === './sod-cases.js,./sod-replay.js', importsOf(path.join(siteDir, 'js', 'sign-or-dont.js')).join());
check('sod-replay.js loads Guard only from ./guard/background.js; sod-cases.js imports nothing', importsOf(path.join(siteDir, 'js', 'sod-replay.js')).join() === './guard/background.js' && importsOf(path.join(siteDir, 'js', 'sod-cases.js')).length === 0);
{
  const replay = fs.readFileSync(path.join(siteDir, 'js', 'sod-replay.js'), 'utf8');
  check('the recorded network never calls a real fetch (sod-replay.js keeps no reference to it)', !/realFetch|fetch\.bind|globalThis\.fetch\(/.test(replay) && /globalThis\.fetch = replayFetch/.test(replay));
}

/* load the site modules from a temporary copy with {"type":"module"}, so Node runs the exact bytes the site serves */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sod-'));
fs.cpSync(path.join(siteDir, 'js', 'guard'), path.join(tmp, 'guard'), { recursive: true });
for (const f of ['sod-cases.js', 'sod-replay.js']) fs.copyFileSync(path.join(siteDir, 'js', f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
const S = await import(pathToFileURL(path.join(tmp, 'sod-cases.js')).href);
const R = await import(pathToFileURL(path.join(tmp, 'sod-replay.js')).href);
const { CASES } = S;

/* 2. payloads, against inject.js */
group('2. the payload is what inject.js sends');
check(`${CASES.length} cases, unique ids, each names its fixture in extension/test/ and a pattern`, CASES.length >= 14 && new Set(CASES.map((c) => c.id)).size === CASES.length && CASES.every((c) => /^extension\/test\/[a-z0-9-]+\.test\.mjs · /.test(c.source) && c.pattern && c.why && c.tell && c.title));
{
  const sources = CASES.map((c) => c.source.split(' · ')[0]);
  const missing = [...new Set(sources)].filter((s) => !fs.existsSync(path.join(root, s)));
  check('every named fixture file exists', missing.length === 0, missing.join(', '));
  const quoted = CASES.flatMap((c) => [...c.source.matchAll(/"([^"]+)"/g)].map((m) => [c, m[1]]));
  const notFound = quoted.filter(([c, q]) => {
    const files = [...new Set(c.source.match(/[a-z0-9-]+\.test\.mjs/g))].map((f) => fs.readFileSync(path.join(extDir, 'test', f), 'utf8'));
    return !files.some((t) => t.includes(q.replace(/^\(\w\) /, '')) || t.includes(q));
  });
  check(`every quoted test name (${quoted.length}) appears in its fixture file`, notFound.length === 0, notFound.map(([c, q]) => `${c.id}: ${q}`).join('; '));
}
async function injectPayload(built) {
  let captured = null;
  const sandbox = {
    location: { host: built.origin }, crypto: globalThis.crypto ?? webcrypto, MessageChannel, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON, structuredClone,
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: () => 0, clearInterval: () => {},
    CustomEvent, MessageEvent,
  };
  // window events, dispatched at once as in a browser; the extension side takes the port inject.js hands over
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
  vm.runInContext(fs.readFileSync(path.join(extDir, 'inject.js'), 'utf8'), sandbox);
  sandbox.window.ethereum = { async request({ method }) { if (method === 'eth_chainId') return S.CHAIN_ID; if (method === 'eth_accounts') return [S.YOU]; return '0xok'; } };
  await new Promise((r) => setTimeout(r, 15));
  await sandbox.window.ethereum.request(structuredClone(built.request)).catch(() => {});
  return captured;
}
const NOW = Math.floor(Date.now() / 1000);
const built = Object.fromEntries(CASES.map((c) => [c.id, S.buildCase(c, NOW)]));
{
  const bad = [];
  for (const c of CASES) {
    const want = await injectPayload(built[c.id]);
    if (!want || canon(want) !== canon(built[c.id].payload)) bad.push(`${c.id}: inject ${canon(want).slice(0, 200)} vs page ${canon(built[c.id].payload).slice(0, 200)}`);
  }
  check(`all ${CASES.length} payloads equal the one inject.js builds for the same wallet request`, bad.length === 0, bad.slice(0, 2).join(' || '));
}

/* 3. verdicts */
group('3. verdicts: extension/background.js and the site copy');
const ext = await R.bootGuard(() => import(pathToFileURL(path.join(extDir, 'background.js')).href));
const site = await R.bootGuard(() => import(pathToFileURL(path.join(tmp, 'guard', 'background.js')).href));
const fromExt = {};
for (const c of CASES) {
  const a = await ext.analyze(built[c.id]);
  const b = await site.analyze(built[c.id]);
  fromExt[c.id] = a;
  check(`${c.id}: extension says ${a.verdict}${a.verdict === c.expect ? '' : ` (case expects ${c.expect})`}; the site copy agrees field for field`, a.verdict === c.expect && canon(a) === canon(b) && !a.error, a.error || (canon(a) !== canon(b) ? 'site copy differs' : `${a.verdict} · ${a.summary ?? ''}`));
}
{
  // a card is marked simulated: false (and never says "No assets leave or enter your wallet") exactly when it has no
  // complete, traced simulation; the recorded cases that simulate keep their rows
  const tx = CASES.filter((c) => fromExt[c.id].kind === 'tx');
  const off = tx.filter((c) => (fromExt[c.id].simulated === false) !== (fromExt[c.id].traced !== true));
  check(`transaction cards (${tx.length}): simulated: false exactly where the simulation was not complete and traced; ${tx.filter((c) => fromExt[c.id].traced === true).length} traced`, tx.length > 0 && off.length === 0 && tx.some((c) => fromExt[c.id].traced === true), off.map((c) => c.id).join(', '));
}
{
  const answers = CASES.map((c) => S.answerOf(fromExt[c.id].verdict));
  const signs = answers.filter((x) => x === 'sign').length;
  check(`balanced: ${signs} cases where the answer is "Sign", ${CASES.length - signs} "Don't sign" (each at least 6)`, signs >= 6 && CASES.length - signs >= 6);
  const kinds = new Set(CASES.map((c) => built[c.id].payload.kind));
  check(`covers transactions, batches, typed data and messages (${[...kinds].join(', ')})`, ['tx', 'batch', 'typed', 'message'].every((k) => kinds.has(k)));
  const want = ['router-drainer', 'router-swap', 'permit2-batch-wallet', 'permit2-router', 'eip7702-unknown', 'lookalike-transfer'];
  check('the brief\'s patterns are all there: a drainer bundle, a normal swap, unlimited Permit2 to an unknown spender, a safe Permit to the canonical router, an EIP-7702 delegation, a look-alike recipient', want.every((id) => CASES.some((c) => c.id === id)));
  check('only "Looks safe" wins with "Sign" (answerOf)', S.answerOf('SAFE_TO_SIGN') === 'sign' && ['REVIEW', 'DO_NOT_SIGN', 'WILL_REVERT', 'ERROR'].every((v) => S.answerOf(v) === 'dont'));
  const net = CASES.filter((c) => fromExt[c.id].warnings?.some((w) => /simulation unavailable|could not simulate/i.test(w.message)));
  check('no case falls back to "simulation unavailable": every tape answers what Guard asks', net.length === 0, net.map((c) => c.id).join(', '));
}

/* 4. the rotation */
group('4. the daily rotation');
{
  const start = Date.parse(`${S.EPOCH}T00:00:00Z`);
  const days = Array.from({ length: 366 }, (_, i) => S.dayKey(new Date(start + i * 86_400_000)));
  const problems = [];
  const seen = new Map();
  for (const d of days) {
    const set = S.dailyCases(d);
    const again = S.dailyCases(d);
    const signs = set.filter((c) => S.answerOf(fromExt[c.id].verdict) === 'sign').length;
    if (set.map((c) => c.id).join() !== again.map((c) => c.id).join()) problems.push(`${d}: not deterministic`);
    if (set.length !== S.ROUNDS || new Set(set).size !== S.ROUNDS) problems.push(`${d}: ${set.length} rounds`);
    if (signs < 2 || S.ROUNDS - signs < 2) problems.push(`${d}: ${signs} signs`);
    if (new Set(set.map((c) => c.title)).size !== set.length) problems.push(`${d}: repeated title`);
    for (const c of set) seen.set(c.id, (seen.get(c.id) || 0) + 1);
  }
  check('366 days from the epoch: five distinct cases a day, the same set every time, at least 2 "Sign" and 2 "Don\'t sign", no repeated title', problems.length === 0, problems.slice(0, 4).join('; '));
  check(`every case comes up over a year (least: ${Math.min(...CASES.map((c) => seen.get(c.id) || 0))} days)`, CASES.every((c) => (seen.get(c.id) || 0) >= 20));
  const firsts = new Set(days.map((d) => S.dailyCases(d)[0].id));
  check(`the case of the day varies (${firsts.size} different first cases)`, firsts.size >= 10);
  check('day numbers: the epoch is Day 1, the next day Day 2', S.dayNumber(S.EPOCH) === 1 && S.dayNumber(S.dayKey(new Date(start + 86_400_000))) === 2);
}

/* 5. the page */
group('5. the page');
const html = fs.readFileSync(path.join(siteDir, 'sign-or-dont.html'), 'utf8');
const js = fs.readFileSync(path.join(siteDir, 'js', 'sign-or-dont.js'), 'utf8');
const css = fs.readFileSync(path.join(siteDir, 'sign-or-dont.css'), 'utf8');
const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
check('CSP: default-src \'none\', scripts, styles and fonts from this site only, connect-src \'self\' (Guard makes no requests; the opt-in pageview and feedback go to /api here), no inline script or style', /default-src 'none'/.test(csp) && /script-src 'self';/.test(csp) && /style-src 'self';/.test(csp) && /font-src 'self';/.test(csp) && /connect-src 'self';/.test(csp) && !/unsafe-inline|unsafe-eval|https?:/.test(csp), csp);
const loaded = [...html.matchAll(/<(?:script|link|img)\b[^>]*(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^https:\/\/leeway\.icu\//.test(u) || true);
const thirdParty = [...html.matchAll(/<(?:script|img)\b[^>]*src="([^"]+)"|<link\b[^>]*rel="(?:stylesheet|preconnect|preload|icon)"[^>]*href="([^"]+)"/g)].map((m) => m[1] || m[2]).filter((u) => /^(https?:)?\/\//.test(u));
check('no script, stylesheet, font or icon from another origin', thirdParty.length === 0 && loaded.length > 0 && !/url\(\s*["']?(https?:)?\/\//.test(css), thirdParty.join(', '));
check('no inline <script> or style attribute (the CSP would block them)', !/<script(?![^>]*\bsrc=)[^>]*>(?!\s*<\/script>)/.test(html.replace(/<script type="module" src="[^"]+"><\/script>/g, '')) && !/\sstyle="/.test(html));
check('fonts are served from the site, with their licences', ['instrument-sans-latin-wght-normal.woff2', 'jetbrains-mono-latin-wght-normal.woff2', 'OFL-instrument-sans.txt', 'OFL-jetbrains-mono.txt'].every((f) => fs.existsSync(path.join(siteDir, 'assets', 'fonts', f))) && /assets\/fonts\/instrument-sans/.test(css));
check('the page script sets text with textContent only (no innerHTML, outerHTML, insertAdjacentHTML or document.write)', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js + fs.readFileSync(path.join(siteDir, 'js', 'sod-cases.js'), 'utf8') + fs.readFileSync(path.join(siteDir, 'js', 'sod-replay.js'), 'utf8')));
{
  const ids = [...js.matchAll(/\$\('([a-zA-Z0-9-]+)'\)/g)].map((m) => m[1]);
  const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
  check(`every element the script uses exists (${new Set(ids).size} ids)`, missing.length === 0, missing.join(', '));
}
check('storage: every localStorage access is inside try/catch', (() => { const uses = [...js.matchAll(/localStorage\.\w+/g)]; return uses.length >= 2 && uses.every((m) => { const before = js.slice(Math.max(0, m.index - 120), m.index); return /try\s*\{[^}]*$/.test(before); }); })());
{
  const content = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
  const labels = (src) => Object.fromEntries([...src.matchAll(/(SAFE_TO_SIGN|REVIEW|DO_NOT_SIGN|WILL_REVERT|ERROR): \['(\w+)', '([^']+)', '([^']+)'\]/g)].map((m) => [m[1], m.slice(2)]));
  check('verdict labels and lines are the overlay\'s (extension/content.js VERDICT)', canon(labels(js)) === canon(labels(content)) && Object.keys(labels(js)).length === 5, canon(labels(js)));
}
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
check(`the Guard version the page names is the extension's (${manifest.version})`, js.includes(`GUARD_VERSION = '${manifest.version}'`) && html.includes(`Guard ${manifest.version} · live in Chrome and Firefox`));
check('every case card says "Test request built from a real pattern"', /Test request built from a real pattern<\/p>/.test(html) && /Test request built from a real pattern \(/.test(html));
check('no "audited", "independent", prize or token wording on the page', !/audit|independent|prize|reward points|airdrop for|\$LEEWAY|token holders/i.test(html.replace(/base-airdrop/g, '')));
check('the share text is plain: "Sign or Don\'t? Day N: S/5 ✅", the marks and the page address, no query string', /`Sign or Don't\? Day \$\{dayNo\}: \$\{score\}\/\$\{ROUNDS\} ✅\\n\$\{rec\.right\.map\(\(x\) => \(x \? '✅' : '❌'\)\)\.join\(''\)\}\\nleeway\.icu\/sign-or-dont\.html`/.test(js));
const index = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
check('index.html links the quiz, in the Guard section too', (index.match(/href="sign-or-dont\.html"/g) || []).length >= 2 && /id="guard"[\s\S]*href="sign-or-dont\.html"[\s\S]*<\/section>/.test(index.split('<!-- ============ LEEWAY GUARD')[1] ?? ''));
check('sitemap.xml lists the page', fs.readFileSync(path.join(siteDir, 'sitemap.xml'), 'utf8').includes('<loc>https://leeway.icu/sign-or-dont.html</loc>'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} Sign or Don't checks passed`);
process.exit(failed ? 1 : 0);
