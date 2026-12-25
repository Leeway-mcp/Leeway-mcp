#!/usr/bin/env node
// Leeway Mini App (site/app/) claims, its own CI step (offline). It lives outside server/ so that main's server/ tree stays
// the published leeway-mcp release while the Mini App ships ahead of it; check-site-claims.mjs does not run it.
//   - the app reads its figures at run time from leeway.icu's own files (core/data.js: /token/burns.json, the single
//     source of truth for burns; /api/supply.json; the homepage's "latest release") and bundles no copy of the burn
//     ledger: no burn transaction hash and no burn figure (the current total, percent, a grouped number of a million
//     or more, a two-decimal percent) appears in any file of the app, so nothing in it can go stale;
//   - the token identity the app bundles (core/data.js TOKEN) is the token of site/token/burns.json and
//     site/api/supply.json, and its proof links use the explorer the site's burn ledger uses (site/js/burns.js);
//   - every absolute URL in the app is on an allowed host (ALLOWED_HOSTS: leeway.icu, links to the explorer, npm,
//     GitHub and t.me, and Telegram's own script); the wallet apps' documented deep-link hosts (WALLET_LINK_HOSTS)
//     only in the one file that builds Allowance Guard's "open in your wallet" links; the app asks no other host for
//     data (no registry.npmjs.org);
//   - site/app/index.html has no third-party <script> tag and a Content-Security-Policy without 'unsafe-inline' or
//     'unsafe-eval'; Telegram's script (TG_SDK) is named only in core/tg.js, which loads it only inside Telegram;
//   - no file in site/app says "audited", "independent", "safe", "rug-proof", "unhackable", "anonymous", talks price or
//     yield, claims Leeway prevents or stops prompt injection (it limits the damage), or says who burns and why
//     (buy-and-burn, "the team buys", buybacks); it says the burns so far all came from the team wallet only while
//     every burns.json row is from it (community/probot/buys.mjs DEPLOYER);
//   - the leeway-mcp version the game models (core/game.js VERSION) is not newer than the homepage "latest release" (the
//     app never names an unpublished release), and no other file of the app names a leeway-mcp version of its own.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BANNED as YIELD_WORDS } from '../server/scripts/crew-claims.mjs';
import { HOME_PATTERNS } from '../server/scripts/i18n-claims.mjs';

export const TG_SDK_HOST = 'telegram.org';
export const TG_SDK_FILE = 'site/app/core/tg.js';
// hosts an absolute URL in site/app may name: the site itself, link targets, and Telegram's script (core/tg.js only)
export const ALLOWED_HOSTS = ['leeway.icu', 'robinhoodchain.blockscout.com', 'www.npmjs.com', 'github.com', 't.me', 'telegram.org'];
// Links that open a page inside a wallet app's own browser (no data is fetched from them), named in one file only.
export const WALLET_LINK_HOSTS = ['metamask.app.link', 'link.trustwallet.com', 'go.cb-w.com'];
export const WALLET_LINK_FILE = 'site/app/screens/allowances/calldata.js';
export const BANNED_WORDS = /\b(audited|independent|safe|rug-proof|unhackable|anonymous)\b/i;
export const PRICE_WORDS = /\b(price[sd]?|pump(?:s|ed|ing)?|moon(?:ing)?|ROI|profit\w*|100x|1000x|to the moon|buy now)\b/i;
// who burns and why is not the app's to say: the ledger counts every transfer to 0x…dEaD, whoever sent it, and the token
// page says there are no buybacks (site/token.html)
export const BURN_SOURCE = /\b(buy[- ]?and[- ]?burns?|buys? (?:it|\$?LEEWAY|tokens?) and (?:sends?|burns?)|buy[- ]?backs?|team buys)\b/i;
export const OVERCLAIM = /\b(prevents?|stops?|blocks?|immune to|solves?)\s+(?:all\s+)?prompt[- ]injections?\b/i;
// "safe" inside CSS/Telegram API names (safe-area, safeAreaInset, contentSafeAreaChanged) is not a claim
const stripApiNames = (s) => s.replace(/safe[-_]?area|SafeArea|safeArea/g, 'inset');
const JS_STRINGS = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const jsText = (src) => (String(src).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1').match(JS_STRINGS) || []).join('\n');
/**
 * What a reader can see in a file: the strings of a script (not its keywords: `return` is not "returns"), the text and
 * the alt/title/aria-label/placeholder/content attributes of a page (plus its inline scripts' strings), any other text file
 * whole. Stylesheets carry no claims.
 */
export function readerText(rel, body) {
  if (/\.css$/i.test(rel)) return '';
  if (/\.m?js$/i.test(rel)) return jsText(body);
  if (/\.html?$/i.test(rel)) {
    const s = String(body);
    const scripts = [...s.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => jsText(m[1])).join('\n');
    const attrs = [...s.matchAll(/\b(?:alt|title|aria-label|placeholder|content)="([^"]*)"/gi)].map((m) => m[1]).join('\n');
    const text = s.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
    return [text, attrs, scripts].join('\n');
  }
  return String(body);
}

// the one pattern for the homepage's "latest release" badge: check-site-claims' own (i18n-claims.mjs HOME_PATTERNS); the app's
// copy (core/data.js HOME_LATEST, browser code that cannot import this file) is checked to be the same regex below
export const HOME_LATEST = HOME_PATTERNS['index.html'].latest;
const homepageVersion = (html) => String(html ?? '').match(HOME_LATEST)?.[1] ?? null;
const grab = (re, s) => String(s ?? '').match(re)?.[1] ?? null;
/** True when version a (x.y.z) is newer than b. */
const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(?:html|js|mjs|css|json|txt|svg|webmanifest)$/i.test(e.name) && fs.statSync(p).size < 2_000_000) out.push(p);
  }
  return out;
}

export function readMiniAppFiles(root) {
  const app = path.join(root, 'site', 'app');
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  const files = walk(app).map((p) => ({ rel: rel(p), body: fs.readFileSync(p, 'utf8') }));
  return {
    files,
    burnsDoc: JSON.parse(read(path.join(root, 'site', 'token', 'burns.json'))),
    supplyDoc: JSON.parse(read(path.join(root, 'site', 'api', 'supply.json')) ?? 'null'),
    homeHtml: read(path.join(root, 'site', 'index.html')),
    siteBurnsJs: read(path.join(root, 'site', 'js', 'burns.js')),
    dataJs: read(path.join(root, 'site', 'app', 'core', 'data.js')),
    gameJs: read(path.join(root, 'site', 'app', 'core', 'game.js')),
    teamWallet: teamWalletOf(read(path.join(root, ...TEAM_WALLET_FILE.split('/')))),
  };
}

// The team wallet: the token deployer, the wallet the team's burns come from (community/probot/buys.mjs DEPLOYER, which
// the buy bot uses to tell team buys apart). The app may say the burns so far all came from it only while every row of
// burns.json says so: the ledger counts every transfer to 0x…dEaD, whoever sent it (community/burns/snapshot.mjs).
export const TEAM_WALLET_FILE = 'community/probot/buys.mjs';
export const teamWalletOf = (js) => String(js ?? '').match(/export const DEPLOYER = '(0x[0-9a-fA-F]{40})'/)?.[1]?.toLowerCase() ?? null;
export const TEAM_CLAIM = /\bteam(?:'s)? wallet\b/i;

/**
 * Server code bundled for the browser, and the Node scripts that build it: site/app/engine/build.mjs (owner-approved
 * 2026-12-24) and the Verify screen's site/app/screens/verify/build.mjs (the same kind: server/src verbatim, guarded by
 * `build.mjs --check` and its parity test). They use what Node has (.at, Object.hasOwn, findLast), so the app loads
 * site/app/core/compat.js first (checked below).
 */
export const ENGINE_GENERATED = Object.freeze(['site/app/engine/leeway-engine.js', 'site/app/engine/build.mjs',
  'site/app/screens/verify/ledger-tools.js', 'site/app/screens/verify/build.mjs']);

/**
 * Not shipped copy, so not checked for wording or hosts: the tests of the core and the shell (site/app/core/test/,
 * site/app/shell/test/), and a screen's tests, dev page and fixtures (site/app/screens/<id>/test/, dev/, fixture(s)/,
 * dev.html, *.fixture.*). The shared living style page site/app/dev/ stays checked.
 */
export const isTestFile = (rel) => /^site\/app\/(?:core|shell|engine)\/test\//.test(rel)
  || /^site\/app\/screens\/[^/]+\/(?:(?:[^/]+\/)*(?:test|tests|dev|fixtures?)\/|dev\.html$|(?:[^/]+\/)*[^/]+\.fixtures?\.[a-z]+$)/.test(rel);

/** Rows [name, ok, extra]. */
export function checkMiniApp({ files, burnsDoc, supplyDoc = null, homeHtml, siteBurnsJs, dataJs, gameJs = null, teamWallet = null }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), ok ? '' : extra]);
  if (!files.length) { add('mini app: site/app/ not present (nothing to check)', true); return rows; }
  // tests, dev pages and fixtures (isTestFile) quote hosts and banned words to test them. The generated engine bundle
  // (server/src verbatim) and its Node build script are not app text either: `build.mjs --check` and the parity test
  // guard them instead (ENGINE_GENERATED)
  const shipped = files.filter((f) => !isTestFile(f.rel) && !ENGINE_GENERATED.includes(f.rel));

  // the ledger is read, never copied
  const reads = /site\('token\/burns\.json'\)/.test(dataJs ?? '');
  add('mini app: core/data.js reads the burn ledger from /token/burns.json', reads, 'getBurns must fetch site(\'token/burns.json\')');
  const copies = [];
  const txs = new Set((burnsDoc.burns || []).map((b) => String(b.tx).toLowerCase()));
  for (const f of shipped) for (const m of f.body.matchAll(/0x[0-9a-fA-F]{64}/g)) if (txs.has(m[0].toLowerCase())) copies.push(`${f.rel}: burn tx ${m[0].slice(0, 10)}…`);
  for (const f of shipped) if (/(?:^|\/)fallback\.js$/.test(f.rel)) copies.push(`${f.rel}: a bundled data copy`);
  add('mini app: no bundled copy of the burn ledger (no burn tx hash in the app)', copies.length === 0, copies.slice(0, 6).join('; '));

  // the one bundled value: the token's identity
  const tok = grab(/contract: '(0x[0-9a-fA-F]{40})'/, dataJs), chain = grab(/chain: '([^']+)'/, dataJs), chainId = Number(grab(/chainId: (\d+)/, dataJs));
  const want = String(burnsDoc.token).toLowerCase();
  const supplyOk = !supplyDoc || (String(supplyDoc.token).toLowerCase() === want && supplyDoc.chain === burnsDoc.chain);
  add('mini app: core/data.js TOKEN is the token of site/token/burns.json and site/api/supply.json',
    tok?.toLowerCase() === want && chain === burnsDoc.chain && chainId === burnsDoc.chainId && supplyOk,
    `app ${tok} ${chain} ${chainId} · burns.json ${burnsDoc.token} ${burnsDoc.chain} ${burnsDoc.chainId}${supplyOk ? '' : ' · supply.json differs'}`);

  // hosts
  const hosts = [];
  for (const f of shipped) {
    for (const m of f.body.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
      const h = m[1].toLowerCase();
      if (WALLET_LINK_HOSTS.includes(h)) { if (f.rel !== WALLET_LINK_FILE) hosts.push(`${f.rel}: ${h} (wallet links belong in ${WALLET_LINK_FILE})`); }
      else if (!ALLOWED_HOSTS.includes(h)) hosts.push(`${f.rel}: ${h}`);
      // Telegram's script: loaded by core/tg.js, allowed by index.html's CSP; nowhere else
      else if (h === TG_SDK_HOST && f.rel !== TG_SDK_FILE && f.rel !== 'site/app/index.html') hosts.push(`${f.rel}: ${h} (Telegram's script belongs in ${TG_SDK_FILE})`);
    }
  }
  add(`mini app: every URL in the app is on an allowed host (${ALLOWED_HOSTS.join(', ')})`, hosts.length === 0, [...new Set(hosts)].slice(0, 6).join('; '));
  const appLatest = grab(/export const HOME_LATEST = (\/.+\/[a-z]*);/, dataJs);
  add('mini app: core/data.js HOME_LATEST is the homepage pattern check-site-claims reads (i18n-claims.mjs)', appLatest === String(HOME_LATEST), `app ${appLatest} · site claims ${HOME_LATEST}`);
  add('mini app: no data from other hosts (core/data.js does not call registry.npmjs.org)', !/registry\.npmjs\.org/.test(dataJs ?? ''), 'read the release from the homepage instead');

  const siteExplorer = grab(/const EXPLORER = '([^']+)'/, siteBurnsJs), appExplorer = grab(/export const EXPLORER = '([^']+)'/, dataJs);
  add('mini app: burn proof links use the burn ledger\'s explorer (site/js/burns.js)', siteExplorer && appExplorer === siteExplorer, `app ${appExplorer} · site ${siteExplorer}`);

  // hardcoded figures anywhere in the app (they are rendered from core/data.js)
  const totalText = (BigInt(burnsDoc.burned) / 10n ** 18n).toLocaleString('en-US');
  const pct = (Number(BigInt(burnsDoc.burned) * 1000000n / BigInt(burnsDoc.totalSupply)) / 10000).toFixed(2) + '%';
  const lastTx = burnsDoc.burns?.at(-1)?.tx;
  const hard = [];
  for (const f of shipped) {
    const t = f.body;
    for (const s of [totalText, pct, lastTx].filter(Boolean)) if (t.includes(s)) hard.push(`${f.rel}: "${s}"`);
    for (const m of t.matchAll(/\b\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?\b/g)) if (m[0] !== '1,000,000,000') hard.push(`${f.rel}: "${m[0]}"`);
    if (!/\.css$/i.test(f.rel)) for (const m of t.matchAll(/\b\d{1,2}\.\d{2}\s?%/g)) hard.push(`${f.rel}: "${m[0]}"`);
  }
  add('mini app: no hardcoded burn figures (render them from core/data.js)', hard.length === 0, [...new Set(hard)].slice(0, 6).join('; '));

  // wording, in every file of the app (tests excluded: they quote the banned words to test them)
  const words = [];
  for (const f of shipped) {
    const t = stripApiNames(readerText(f.rel, f.body));
    for (const [label, re] of [['banned word', BANNED_WORDS], ['price talk', PRICE_WORDS], ['yield talk', YIELD_WORDS], ['prompt-injection overclaim', OVERCLAIM], ['burn source claim', BURN_SOURCE]]) {
      const m = t.match(re);
      if (m) words.push(`${f.rel}: ${label} "${m[0]}"`);
    }
  }
  add('mini app: no "audited/independent/safe/rug-proof/unhackable/anonymous", price, yield, prompt-injection overclaims or buy-and-burn claims', words.length === 0, words.slice(0, 6).join('; '));

  // "so far all from the team wallet": true only while every burn in the ledger was sent by the team wallet
  const teamSays = shipped.filter((f) => TEAM_CLAIM.test(readerText(f.rel, f.body))).map((f) => f.rel);
  if (teamSays.length) {
    const others = (burnsDoc.burns || []).filter((b) => !teamWallet || String(b.from ?? '').toLowerCase() !== teamWallet);
    add(`mini app: the burns are said to come from the team wallet (${teamSays.join(', ')}), and every burns.json row is from it (${TEAM_WALLET_FILE} DEPLOYER)`,
      Boolean(teamWallet) && others.length === 0,
      !teamWallet ? `no DEPLOYER address in ${TEAM_WALLET_FILE}` : !others.length ? '' : `${others.length} burn(s) from another sender, e.g. #${others[0].n} from ${others[0].from}: change the copy (e.g. "whoever sent it")`);
  }

  // Telegram's iOS web view follows the phone's iOS: 15.0-15.3 lack Array/String .at(), Object.hasOwn, findLast, structuredClone
  const modern = [];
  for (const f of shipped.filter((x) => /\.m?js$/.test(x.rel))) {
    for (const m of f.body.matchAll(/\.at\(|\bObject\.hasOwn\(|\.findLast(?:Index)?\(|\bstructuredClone\(/g)) modern.push(`${f.rel}: ${m[0]}`);
  }
  add('mini app: no API newer than iOS 15.0 web views (.at(), Object.hasOwn, findLast, structuredClone)', modern.length === 0, [...new Set(modern)].slice(0, 6).join('; '));
  // the generated bundles do use them: core/compat.js adds them, imported first by main.js
  const gen = files.filter((f) => ENGINE_GENERATED.includes(f.rel) && /\.js$/.test(f.rel));
  if (gen.length) {
    const main = files.find((f) => f.rel === 'site/app/main.js')?.body ?? '';
    const compat = files.find((f) => f.rel === 'site/app/core/compat.js')?.body ?? '';
    const genModern = [...new Set(gen.flatMap((f) => [...f.body.matchAll(/\.at\(|\bObject\.hasOwn\(|\.findLast(?:Index)?\(|\bstructuredClone\(/g)].map((m) => m[0])))];
    const covered = { '.at(': /'at'/, 'Object.hasOwn(': /'hasOwn'/, '.findLast(': /'findLast'/, '.findLastIndex(': /'findLastIndex'/ };
    const missing = genModern.filter((k) => !covered[k] || !covered[k].test(compat));
    add('mini app: the generated bundles\' newer APIs are added by core/compat.js, which main.js imports first',
      /^import\s/m.exec(main)?.index === main.indexOf("import './core/compat.js';") && missing.length === 0,
      missing.length ? `not in compat.js: ${missing.join(', ')}` : 'main.js must import ./core/compat.js before anything else');
  }

  // the modelled version: one constant (core/game.js VERSION), never ahead of the release the homepage names
  if (gameJs !== null) {
    const modelled = grab(/export const VERSION = '(\d+\.\d+\.\d+)';/, gameJs), shown = homepageVersion(homeHtml);
    add('mini app: the game\'s modelled leeway-mcp version (core/game.js VERSION) is not newer than the homepage "latest release"',
      modelled && shown && !newer(modelled, shown), `game ${modelled} · homepage ${shown}${modelled && shown && newer(modelled, shown) ? ': that release is not out; keep VERSION at the published one' : ''}`);
    const named = [];
    for (const f of shipped) {
      for (const m of readerText(f.rel, f.body).matchAll(/\bleeway-mcp\s+v?(\d+\.\d+\.\d+)\b/gi)) named.push(`${f.rel}: "${m[0]}"`);
    }
    add('mini app: no leeway-mcp version typed into the app\'s text (labels are built from core/game.js VERSION)', named.length === 0, named.slice(0, 6).join('; '));
  }

  const index = files.find((f) => f.rel === 'site/app/index.html');
  if (index) {
    const srcs = [...index.body.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
    const third = srcs.filter((x) => /^(?:https?:)?\/\//.test(x));
    add('mini app: index.html has no third-party <script> tag (Telegram\'s script is loaded by core/tg.js, inside Telegram only)', third.length === 0, third.join(', '));
    const csp = grab(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i, index.body);
    add('mini app: index.html sets a Content-Security-Policy without unsafe-inline or unsafe-eval', csp && /script-src 'self'/.test(csp) && !/unsafe-(?:inline|eval)/.test(csp), csp ?? 'no CSP meta tag');
    const inline = [...index.body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>/g)].length;
    add('mini app: index.html has no inline script', inline === 0, `${inline} inline <script>`);
  }
  return rows;
}

// ---- CLI ----------------------------------------------------------------------------------------------------------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let failed = 0;
  for (const [name, ok, extra] of checkMiniApp(readMiniAppFiles(root))) { console.log(`${ok ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!ok) failed++; }
  process.exitCode = failed ? 1 : 0;
}
