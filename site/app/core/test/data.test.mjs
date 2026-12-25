// Data layer: parsing against the real site/token/burns.json, site/api/supply.json and homepage, the claims check
// check-site-claims runs on site/app/, caching, timeouts and the "unavailable" answer with a fake fetch and storage.
// Run: node site/app/core/test/data.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { loadCore, repoRoot, reporter } from './_load.mjs';
import { checkMiniApp, readMiniAppFiles, HOME_LATEST } from '../../../../server/scripts/miniapp-claims.mjs';

const D = await loadCore('data');
const { check, done } = reporter('data');
const json = (p) => JSON.parse(fs.readFileSync(path.join(repoRoot, p), 'utf8'));
const burnsDoc = json('site/token/burns.json');
const supplyDoc = json('site/api/supply.json');
const home = fs.readFileSync(path.join(repoRoot, 'site', 'index.html'), 'utf8');
const homeText = (id) => home.match(new RegExp(`id="${id}">([^<]*)<`))?.[1];

// ---- parsing the real files -----------------------------------------------------------------------------------------
const b = D.parseBurns(burnsDoc);
check('getBurns shape: count, totalTokens, pctOfSupply, last{amount, at, tx, url}, list[{n, amount, at, tx}]',
  Number.isInteger(b.count) && typeof b.totalTokens === 'number' && typeof b.pctOfSupply === 'number'
  && ['amount', 'at', 'tx', 'url'].every((k) => k in b.last) && b.list.every((r) => ['n', 'amount', 'at', 'tx'].every((k) => k in r)));
check('count and list match burns.json', b.count === burnsDoc.count && b.list.length === burnsDoc.burns.length);
check('list is newest first; last is the newest burn', b.list[0].n === burnsDoc.count && b.last.n === burnsDoc.count && b.last.tx === burnsDoc.burns.at(-1).tx && b.last.at === burnsDoc.burns.at(-1).time);
check('percent and total read exactly like the homepage fallback (index.html)', `${b.pctText}` === homeText('burnPct') && b.totalTokensText === homeText('burnTotal') && String(b.count) === homeText('burnCount'), `${b.pctText} ${b.totalTokensText} · page ${homeText('burnPct')} ${homeText('burnTotal')}`);
check('totalTokens is burned / 1e18 (4 decimals)', Math.abs(b.totalTokens - Number(BigInt(burnsDoc.burned) / 10n ** 14n) / 1e4) < 1e-9);
check('amounts are tokens, not raw units', b.list.every((r) => r.amount > 0 && r.amount < 1e9) && b.last.amountRaw === burnsDoc.burns.at(-1).amount);
const burnsJs = fs.readFileSync(path.join(repoRoot, 'site', 'js', 'burns.js'), 'utf8');
check('proof link per burn uses the site\'s explorer and /tx/ pattern (site/js/burns.js)', burnsJs.includes(`const EXPLORER = '${D.EXPLORER}'`) && burnsJs.includes('${EXPLORER}/tx/${esc(b.tx)}') && b.list.every((r) => r.url === `${D.EXPLORER}/tx/${r.tx}`));

const f = D.parseFacts(supplyDoc);
check('getFacts shape: contract, chain, supplyTotal, burnedPct', /^0x[0-9a-f]{40}$/.test(f.contract) && f.chain === 'Robinhood Chain' && typeof f.supplyTotal === 'number' && typeof f.burnedPct === 'number');
check('facts: contract is the token of burns.json, supplyTotal is /api/supply total', f.contract === burnsDoc.token.toLowerCase() && Math.abs(f.supplyTotal - Number(supplyDoc.breakdown.total.raw.slice(0, -14)) / 1e4) < 1e-6, `${f.supplyTotal}`);
check('facts.contractUrl is the token page on the same explorer', f.contractUrl === `${D.EXPLORER}/token/${burnsDoc.token}`);

// ---- refusing bad data ------------------------------------------------------------------------------------------
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const mutate = (fn) => { const d = structuredClone(burnsDoc); fn(d); return d; };
check('parseBurns refuses a count that does not match the list', throws(() => D.parseBurns(mutate((d) => { d.count++; }))));
check('parseBurns refuses rows that do not add up to burned', throws(() => D.parseBurns(mutate((d) => { d.burned = String(BigInt(d.burned) + 1n); }))));
check('parseBurns refuses a malformed tx (no javascript: links)', throws(() => D.parseBurns(mutate((d) => { d.burns[0].tx = 'javascript:alert(1)'; }))));
check('parseBurns refuses a non-numeric amount', throws(() => D.parseBurns(mutate((d) => { d.burns[0].amount = '1e30'; }))));
check('parseFacts refuses inconsistent supply', throws(() => D.parseFacts({ ...supplyDoc, breakdown: { ...supplyDoc.breakdown, total: { raw: '1' } } })));
const homeVersion = home.match(HOME_LATEST)?.[1];
check('data.js HOME_LATEST is the site claims pattern', String(D.HOME_LATEST) === String(HOME_LATEST));
check('parseRelease reads the homepage "latest release" badge', JSON.stringify(D.parseRelease(home)) === JSON.stringify({ version: homeVersion, url: `https://www.npmjs.com/package/leeway-mcp/v/${homeVersion}` }), JSON.stringify(D.parseRelease(home)));
check('app/release.json names the homepage badge version (site-dist --check keeps them equal)', json('site/app/release.json').version === homeVersion);
check('parseRelease refuses a page without the badge', throws(() => D.parseRelease('<html><b>v1.2.3</b></html>')));

// ---- nothing bundled but the token identity -------------------------------------------------------------------------
check('TOKEN is the token, chain and chain id of burns.json', D.TOKEN.contract === burnsDoc.token.toLowerCase() && D.TOKEN.chain === burnsDoc.chain && D.TOKEN.chainId === burnsDoc.chainId);
const ub = D.unavailableBurns(), uf = D.unavailableFacts();
check('unavailable burns carry no figure', ub.count === null && ub.totalTokens === null && ub.pctOfSupply === null && ub.last === null && ub.list.length === 0);
check('unavailable facts carry the token identity only', uf.contract === f.contract && uf.chain === f.chain && uf.contractUrl === f.contractUrl && uf.supplyTotal === null && uf.burnedPct === null);
check('no core file bundles a copy of the ledger (core/fallback.js is gone)', !fs.existsSync(path.join(repoRoot, 'site', 'app', 'core', 'fallback.js')));

// the claims check itself: passes on the tree, fails on a bundled ledger copy, other hosts or a hardcoded figure
const files = readMiniAppFiles(repoRoot);
const rows = checkMiniApp(files);
check('miniapp-claims passes on this tree', rows.every(([, ok]) => ok), rows.filter(([, ok]) => !ok).map(([n, , e]) => `${n} ${e}`).join(' | '));
check('miniapp-claims fails on a bundled copy of the ledger (a burn tx hash in the app)', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/core/snap.js', body: `export const LAST = '${burnsDoc.burns.at(-1).tx}';` }] }).some(([n, ok]) => !ok && /bundled copy/.test(n)));
check('miniapp-claims fails when data.js stops reading /token/burns.json', checkMiniApp({ ...files, dataJs: files.dataJs.replace("site('token/burns.json')", "'/burns-copy.json'") }).some(([n, ok]) => !ok && /reads the burn ledger/.test(n)));
check('miniapp-claims fails when data.js asks the npm registry', checkMiniApp({ ...files, dataJs: `${files.dataJs}\nconst NPM = 'https://registry.npmjs.org/leeway-mcp';` }).some(([n, ok]) => !ok && /other hosts/.test(n)));
check('miniapp-claims fails on a URL to a host outside the allowlist', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/ui/x.js', body: "fetch('https://api.example.com/price')" }] }).some(([n, ok]) => !ok && /allowed host/.test(n)));
check('miniapp-claims fails when Telegram\'s script is named outside core/tg.js', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/ui/y.js', body: "const s = 'https://telegram.org/js/telegram-web-app.js';" }] }).some(([n, ok]) => !ok && /allowed host/.test(n)));
check('miniapp-claims fails when the TOKEN constant is not the burns.json token', checkMiniApp({ ...files, dataJs: files.dataJs.replace(/contract: '0x[0-9a-f]{40}'/, `contract: '0x${'1'.repeat(40)}'`) }).some(([n, ok]) => !ok && /TOKEN/.test(n)));
check('miniapp-claims fails on a burn figure hardcoded in the UI', checkMiniApp({ ...files, files: [...files.files.filter((f) => f.rel !== 'site/app/index.html'), { rel: 'site/app/index.html', body: `<meta http-equiv="Content-Security-Policy" content="script-src 'self'"><p>${b.pctText} burned</p>` }] }).some(([n, ok]) => !ok && /hardcoded/.test(n)));
check('miniapp-claims fails on banned wording, price talk and overclaims', ['A safe wallet', 'audited', 'price target', 'Leeway prevents prompt injection', 'earn yield'].every((t) => checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/x.html', body: `<p>${t}</p>` }] }).some(([n, ok]) => !ok && /wording|audited/.test(n))));
check('miniapp-claims fails on a claim about who burns (buy-and-burn, team buys, buybacks)', ['Team buy-and-burn', 'The team buys $LEEWAY and sends it to 0xdEaD', 'weekly buybacks'].every((t) => checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/b.html', body: `<p>${t}</p>` }] }).some(([n, ok]) => !ok && /buy-and-burn/.test(n))));
{
  // "so far all from the team wallet" (ui/burns.js) holds only while every burn in burns.json is from the team wallet
  const team = (rows) => rows.find(([n]) => /team wallet/.test(n));
  check('the Burns screen says the burns so far are from the team wallet, and the claims row checks it against burns.json', files.teamWallet === '0xeffb0d7e9c0bea93de231bbfdd3a76111ace2ad3' && team(checkMiniApp(files))?.[1] === true, JSON.stringify(team(checkMiniApp(files))));
  const stranger = { ...files.burnsDoc, burns: [...files.burnsDoc.burns, { ...files.burnsDoc.burns[0], n: 999, from: `0x${'4'.repeat(40)}` }] };
  check('miniapp-claims fails on "team wallet" copy once a burn comes from another sender', team(checkMiniApp({ ...files, burnsDoc: stranger }))?.[1] === false);
  check('miniapp-claims fails on "team wallet" copy when the team wallet cannot be read', team(checkMiniApp({ ...files, teamWallet: null }))?.[1] === false);
  const neutral = files.files.map((x) => ({ ...x, body: x.body.replace(/so far all from the team wallet/g, 'whoever sent it') }));
  check('without "team wallet" copy a burn from any sender is fine', !team(checkMiniApp({ ...files, files: neutral, burnsDoc: stranger })) && checkMiniApp({ ...files, files: neutral, burnsDoc: stranger }).every(([, ok]) => ok));
}
check('miniapp-claims fails when data.js HOME_LATEST drifts from the site claims pattern', checkMiniApp({ ...files, dataJs: files.dataJs.replace(/export const HOME_LATEST = .*;/, 'export const HOME_LATEST = /<b>v([\\d.]+)<\\/b>/;') }).some(([n, ok]) => !ok && /HOME_LATEST/.test(n)));
check('miniapp-claims fails on .at() in a shipped script (iOS 15.0-15.3)', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/ui/q.js', body: 'const x = list.at(-1);' }] }).some(([n, ok]) => !ok && /iOS 15/.test(n)));
check('miniapp-claims allows safe-area CSS and Telegram API names', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/x.css', body: 'padding: env(safe-area-inset-top)' }, { rel: 'site/app/y.js', body: "on('contentSafeAreaChanged'); const t = 'safe-area';" }] }).every(([, ok]) => ok));
check('miniapp-claims ignores JS keywords (return is not "returns")', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/z.js', body: 'function f() { return 1; }' }] }).every(([, ok]) => ok));
{
  const withIndex = (body) => checkMiniApp({ ...files, files: [...files.files.filter((f) => f.rel !== 'site/app/index.html'), { rel: 'site/app/index.html', body }] });
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'">`;
  check('miniapp-claims fails on a third-party <script> tag (Telegram\'s included: core/tg.js loads it)', [withIndex(`${csp}<script src="https://cdn.example.com/x.js"></script>`), withIndex(`${csp}<script src="https://telegram.org/js/telegram-web-app.js?65"></script>`)].every((r) => r.some(([n, ok]) => !ok && /third-party <script>/.test(n))));
  check('miniapp-claims fails without a CSP, or with unsafe-inline', [withIndex('<p>x</p>'), withIndex(`<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline'">`)].every((r) => r.some(([n, ok]) => !ok && /Content-Security-Policy/.test(n))));
  check('miniapp-claims fails on an inline script', withIndex(`${csp}<script>alert(1)</script>`).some(([n, ok]) => !ok && /inline script/.test(n)));
}
{
  const ahead = files.gameJs.replace(/export const VERSION = '[^']+';/, "export const VERSION = '99.0.0';");
  check('miniapp-claims fails when the game models a release newer than the homepage "latest release"', checkMiniApp({ ...files, gameJs: ahead }).some(([n, ok]) => !ok && /modelled leeway-mcp version/.test(n)));
  check('miniapp-claims fails on a leeway-mcp version typed into the app text', checkMiniApp({ ...files, files: [...files.files, { rel: 'site/app/v.js', body: "const t = 'Models leeway-mcp 9.9.9';" }] }).some(([n, ok]) => !ok && /version typed/.test(n)));
}

// ---- fetching: live, cache, stale, unavailable, timeout ---------------------------------------------------------------
function fakeStorage() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; }
const ok = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
const okText = (body) => Promise.resolve({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });
{
  let t = 1_000_000, calls = [];
  const storage = fakeStorage();
  const releaseDoc = json('site/app/release.json');
  const fetchImpl = (url) => { calls.push(url); return url.endsWith('token/burns.json') ? ok(burnsDoc) : url.endsWith('api/supply.json') ? ok(supplyDoc) : url.endsWith('app/release.json') ? ok(releaseDoc) : okText(home); };
  const data = D.createData({ fetchImpl, storage, siteRoot: 'https://leeway.icu/', now: () => t });
  const r1 = await data.getBurns();
  check('first read is live from /token/burns.json (site root, not /app/)', r1.source === 'live' && calls[0] === 'https://leeway.icu/token/burns.json' && r1.count === burnsDoc.count);
  const r2 = await data.getBurns();
  check('second read within the TTL comes from the cache, no fetch', r2.source === 'cache' && calls.length === 1);
  check('the cache is in sessionStorage too', [...storage.m.keys()].some((k) => k === 'leeway-app:v2:burns'));
  const other = D.createData({ fetchImpl: () => Promise.reject(new Error('offline')), storage, siteRoot: 'https://leeway.icu/', now: () => t });
  check('a new page in the same session reads the sessionStorage copy', (await other.getBurns()).source === 'cache');
  t += D.TTL_MS.burns + 1;
  check('after the TTL a failed fetch serves the stale copy', (await other.getBurns()).source === 'stale');
  const [a, c] = await Promise.all([data.getFacts(), data.getFacts()]);
  check('concurrent reads share one request', a.source === 'live' && c.source === 'live' && calls.filter((u) => u.endsWith('api/supply.json')).length === 1);
  const rel = await data.getRelease();
  check('getRelease reads app/release.json (not the 166 KB homepage, not npm), the homepage badge\'s version (review 18ba F11)', rel.version === homeVersion && rel.source === 'live' && calls.includes('https://leeway.icu/app/release.json') && !calls.includes('https://leeway.icu/'));
  check('parseReleaseFile: a version or nothing', D.parseReleaseFile({ version: '1.2.3' }).url.endsWith('/v/1.2.3') && [null, {}, { version: 'x' }, { version: 3 }, []].every((d) => { try { D.parseReleaseFile(d); return false; } catch { return true; } }));
  check('every request goes to leeway.icu', calls.every((u) => u.startsWith('https://leeway.icu/')), calls.join(', '));
  check('fresh: true skips the cache', (await data.getBurns({ fresh: true })).source === 'live');
}
{
  const data = D.createData({ fetchImpl: () => Promise.reject(new Error('offline')), storage: null, siteRoot: 'https://leeway.icu/' });
  const [bb, rr, fa] = await Promise.all([data.getBurns(), data.getRelease(), data.getFacts()]);
  check('offline with no cache: "unavailable" for all three, no figures', bb.source === 'unavailable' && rr.source === 'unavailable' && fa.source === 'unavailable' && bb.count === null && rr.version === null && fa.contract === burnsDoc.token.toLowerCase());
  const bad = D.createData({ fetchImpl: () => ok({ nonsense: true }), storage: null, siteRoot: 'https://leeway.icu/' });
  check('malformed JSON from the network answers unavailable', (await bad.getBurns()).source === 'unavailable');
  const http = D.createData({ fetchImpl: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }), storage: null, siteRoot: 'https://leeway.icu/' });
  check('an HTTP error answers unavailable', (await http.getFacts()).source === 'unavailable');
  const started = Date.now();
  const hang = D.createData({ fetchImpl: () => new Promise(() => {}), storage: null, siteRoot: 'https://leeway.icu/', timeoutMs: 50 });
  const h = await hang.getBurns();
  check('a fetch that never answers times out and answers unavailable', h.source === 'unavailable' && Date.now() - started < 2000);
  const broken = D.createData({ fetchImpl: () => ok(burnsDoc), storage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } }, siteRoot: 'https://leeway.icu/' });
  check('a storage that throws (private mode) does not break reads', (await broken.getBurns()).source === 'live');
}

done();
