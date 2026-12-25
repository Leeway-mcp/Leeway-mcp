#!/usr/bin/env node
// Checks that what the site promises about installing Leeway is true on the npm registry:
//   1. the package named in every `npx -y <name>` snippet on the site exists on npm and is not a placeholder;
//   2. the version the homepage shows as "latest release" is published on npm;
//   3. every downloadable bundle the site links to (a .mcpb or a GitHub release asset) really exists, and the Claude
//      Desktop button (index.html, docs.html) uses the stable release-asset URL from mcpb-config.mjs, whether it is
//      still "coming with the next release" (data-mcpb-url, no link) or a live download (href, checked in 3).
//   4. the static burn figures in index.html (shown before JS runs) match site/token/burns.json (offline check).
//   5. break-leeway.html shows no reward amount, payout wallet or red-team count that differs from
//      community/bounties/program.json and CHANGELOG.md; placeholders carry no numbers (offline, break-leeway-claims.mjs).
//   6. treasury: site/treasury/ledger.json verifies, and no treasury number is shown until
//      site/treasury/config.json has an address (offline check, see site-claims-treasury.mjs).
//   6b. the Radar bot item on token.html says "takes no payment" exactly while community/radar-bot/plans.json has no
//      price, and shows every price once one is set (offline, radar-claims.mjs).
//   7. every tool count the site states (index.html, docs.html, developers.html, js/main.js) is the count of src/profiles.js,
//      and the homepage catalog lists exactly the tools of the default `full` profile (offline check).
//   8. no site page, README, isolation guide, roadmap, release notes, changelog section or compose comment claims a
//      published Docker image (none is published yet) unless LEEWAY_IMAGE_PUBLISHED=<version> or --image-published
//      says one is (offline check, image-claims.mjs). Likewise no reader-facing page claims the Python package
//      `leeway-guard` is on PyPI, or installs it by name, unless LEEWAY_PYPI_PUBLISHED=<version> or --pypi-published
//      says a release is there (offline check, pypi-claims.mjs).
//   9. developer pages (developers.html, compare.html): every Leeway version they name is published on npm, every
//      preview flag they mention sits next to a "Preview" label, and every comparison row names its sources and the
//      date they were checked (offline, except the npm lookup).
//   9b. site/break-leeway/round-N-reports.json names only releases that are on npm (latestRelease and every public fix).
//  10. community/bounty/rounds/ only moves forward since --base <rev> (default origin/main; break-leeway-history.mjs).
//  11. `leeway-mcp try` (1.2.0): while no published leeway-mcp version has it, every site page that offers
//      `npx -y leeway-mcp try` also says "available from 1.2.0" (try.html does).
//  11b. `leeway-mcp new` (1.4.0): the same for the starter projects: while no published leeway-mcp version has it,
//      every site page that offers `npx -y leeway-mcp new` also says "available from 1.4.0".
//  11c. 1.5.0 features (ledger export NDJSON, the export manifest and `ledger verify-export`, the sanctions list pin,
//      the x402 Trust Index facts): while no published leeway-mcp version is 1.5.0 or later, every section of a site
//      page that names one of them also says "available from 1.5.0".
//  11d. the reverse: a site page or README (the root one and the packaged one) that labels a version "npm publish
//      pending", "not on npm yet" (or says "Not in the version on npm today" next to a 1.5.0 feature) once npm has that
//      version or a later one fails, so the labels go with the release (hands-on review 1.5.0, P3-4). The label is read
//      in the text a reader sees, before or after its version, in parentheses or a <span> (npm-label-claims.mjs, N2); in
//      Markdown also on a wrapped list item's indented lines and in a table cell, with its row's version (1.5.1 P3-C).
//  11e. 1.6.0 to 1.8.0 lab features (the MCP spend firewall and its wallet presets, owner-signed portable mandates and
//      ledger head anchors, ledger reservations for authorized maximums, the MCP Apps budget card and session offer): the
//      same with "available from 1.9.0", the first npm release with them, and no page calls them released (lab-claims.mjs).
//  12. site ops: every page loads consent.js before analytics.js, offers Cookie settings and Feedback,
//      and no third-party analytics domain appears anywhere under site/ (offline, site-claims-ops.mjs).
//  13. Crew Pass: site/crew.html shows the threshold, window, grace, tiers and bot handle exactly as
//      community/crew/config.json says (no threshold number while it is null), and the crew pages carry no
//      yield/earn/returns wording, no chat or polls, and the anti-phishing line (offline, crew-claims.mjs).
//  14. Agent profiles: site/agent/ is CSP-strict, verifies statements in the browser with verified-core, has no
//      yield words, and any committed profile file is built from a verified statement (offline, agent-claims.mjs).
//  15. no site page, site script, season text or leaderboard file says points come from holding $LEEWAY, and the season
//      config has no hold source (owner rule: no hold-to-earn; offline, no-hold-points-claims.mjs).
//  16. no site page, site script, llms.txt, README, roadmap or threat model claims holder rewards (holder rewards, epoch
//      payouts, hold to earn, staking yield, ...); nothing links rewards.html, the sitemap does not list it, and
//      rewards.html stays a noindex notice that holder rewards were dropped (offline, no-hold-points-claims.mjs).
//  17. merchant statements: while no release has them, every part of a site page that names them says "not in a
//      published release yet"; such a page says "not ratings" and "not a certification", and no sentence about them
//      uses endorsement words (offline, merchant-claims.mjs).
//  18. the translated homepages (site/zh/index.html, site/ko/index.html): checks 2, 3, 4, 7 and 11 run on them too,
//      with their own wording (HOME_PATTERNS), and each keeps the ids, classes, versions, links, commands and labels
//      of index.html, hreflang alternates and language switchers on every homepage, and none of the Chinese or Korean
//      wording the English page would never use (offline, i18n-claims.mjs; see docs/i18n.md).
//  19. the homepages' JSON-LD gives Leeway Guard the version in extension/manifest.json (the store build; offline).
// Runs in CI so the site can never again advertise an install command or a release that does not exist.
// Usage: node server/scripts/check-site-claims.mjs [--base <rev>|none] [--retries <n>]   (exit 1 on any mismatch, exit 0 with a note when offline and --allow-offline;
//   --retries: tries of the network checks while the only failures are the version being released not on npm or GitHub yet)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBreakLeewayFiles, reportsReleases } from './break-leeway-claims.mjs';
import { checkRoundHistory } from './break-leeway-history.mjs';
import { checkTreasury, readTreasuryFiles } from './site-claims-treasury.mjs';
import { checkRadarClaims, readRadarFiles } from './radar-claims.mjs';
import { checkImageClaims } from './image-claims.mjs';
import { checkPypiClaims } from './pypi-claims.mjs';
import { checkSiteOps, readSiteOpsFiles } from './site-claims-ops.mjs';
import { checkCrew, readCrewFiles } from './crew-claims.mjs';
import { staleNpmLabels, npmLabelFiles } from './npm-label-claims.mjs';
import { checkAgentPages, readAgentFiles } from './agent-claims.mjs';
import { checkNoHoldPoints, readNoHoldFiles, checkNoHolderRewards, readNoHolderRewardsFiles } from './no-hold-points-claims.mjs';
import { checkMerchantClaims, readMerchantFiles } from './merchant-claims.mjs';
import { checkLabClaims, readLabPages, labPublished } from './lab-claims.mjs';
import { catalogue } from '../src/profiles.js';
import { MCPB_URL } from './mcpb-config.mjs';
import { checkI18n, readI18nFiles, HOME_PATTERNS, availableFrom } from './i18n-claims.mjs';
import { retryTransient, retriesArg, retryDelaysArg, onlyReleaseMissing, releaseAssetPending } from './site-claims-retry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const allowOffline = process.argv.includes('--allow-offline');
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!ok) failed++; };

const pages = ['index.html', 'docs.html', 'developers.html', 'compare.html'].map((f) => [f, fs.readFileSync(path.join(root, 'site', f), 'utf8')]);
// the translated homepages (Simplified Chinese, Korean), checked like index.html with their own wording (HOME_PATTERNS)
const homes = [['index.html', pages[0][1]], ...Object.keys(HOME_PATTERNS).filter((f) => f !== 'index.html').map((f) => [f, fs.readFileSync(path.join(root, 'site', f), 'utf8')])];
const translated = homes.slice(1);
const names = new Set();
for (const [, html] of [...pages, ...translated]) for (const m of html.matchAll(/npx\s+(?:-y\s+)?([a-z0-9@/._-]+)/gi)) if (!m[1].startsWith('-')) names.add(m[1].replace(/@[\d.]+.*$/, ''));
const home = pages[0][1];
const shown = home.match(HOME_PATTERNS['index.html'].latest)?.[1];

// Claude Desktop button (offline): one per install block, always the stable asset URL, never a tag-pinned or
// hand-typed one. A "soon" button carries the URL in data-mcpb-url (not an href, so nothing is linked); a live one
// is an href, which the HEAD check at the end requires to download.
for (const [name, html] of [...pages, ...translated]) {
  const urls = [...html.matchAll(/data-mcpb-url="([^"]+)"/g)].map((m) => m[1]);
  const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')).filter((u) => /\.mcpb(?:[?#]|$)/.test(u));
  const soon = (html.match(/data-install-link="mcpb"[^>]*aria-disabled="true"/g) || []).length;
  const live = (html.match(/<a\b[^>]*data-install-link="mcpb"[^>]*href="/g) || []).length;
  for (const u of [...urls, ...links]) check(`${name}: Claude Desktop bundle URL is the stable release asset`, u === MCPB_URL, u === MCPB_URL ? '' : `${u} (expected ${MCPB_URL})`);
  if (['index.html', 'docs.html', ...translated.map(([f]) => f)].includes(name)) check(`${name}: exactly one Claude Desktop bundle button`, soon + live === 1, `soon ${soon} · live ${live}`);
}

// Burn fallback text must match the committed snapshot (refresh both with community/burns/snapshot.mjs).
{
  const snap = JSON.parse(fs.readFileSync(path.join(root, 'site', 'token', 'burns.json'), 'utf8'));
  const pct = (Number(BigInt(snap.burned) * 1000000n / BigInt(snap.totalSupply)) / 10000).toFixed(2) + '%';
  const total = (BigInt(snap.burned) / 10n ** 18n).toLocaleString('en-US');
  const want = { heroBurnPct: pct, burnTotal: total, burnPct: pct, burnCount: String(snap.count), bar: pct };
  for (const [name, html] of homes) {
    const grab = (re) => html.match(re)?.[1];
    const got = { heroBurnPct: grab(/id="heroBurnPct">([^<]*)</), burnTotal: grab(/id="burnTotal">([^<]*)</), burnPct: grab(/id="burnPct">([^<]*)</), burnCount: grab(/id="burnCount">([^<]*)</), bar: grab(/class="burns__bar"[^>]*><span style="--p:([^"]*)"/) };
    for (const k of Object.keys(want)) check(`${name === 'index.html' ? '' : `${name}: `}burn fallback ${k} matches token/burns.json`, got[k] === want[k], `page ${got[k]} · snapshot ${want[k]}`);
  }
}

// Leeway Guard's JSON-LD version: the extension's manifest version, which is the build in the stores.
{
  const want = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8')).version;
  for (const [name, html] of homes) {
    const got = [...html.matchAll(/"name":"Leeway Guard"[^{}]*?"softwareVersion":"([^"]*)"/g)].map((m) => m[1]);
    check(`${name} JSON-LD: Leeway Guard softwareVersion is the extension's ${want}`, got.length === 1 && got[0] === want, `page ${got.join(', ') || 'not found'}`);
  }
}

// Tool counts: what the site says must be what src/profiles.js registers (on-chain limits off, the default).
{
  const prof = catalogue({ LEEWAY_ONCHAIN_LIMITS: 'off' }).profiles;
  const n = { readonly: prof.readonly.length, payments: prof.payments.length, full: prof.full.length };
  const docs = pages[1][1];
  const all = (html, re) => [...html.matchAll(re)].map((m) => m.slice(1).map(Number));
  const expectAll = (name, found, want) => check(`${name}: ${found.length ? found.map((f) => f.join('/')).join(', ') : 'pattern not found'} (profiles.js ${want.join('/')})`, found.length > 0 && found.every((f) => f.every((v, i) => v === want[i])));
  for (const [name, html] of homes) {
    const P = HOME_PATTERNS[name];
    expectAll(`${name} hero counter`, all(html, P.heroTools), [n.full]);
    expectAll(`${name} "MCP tools in v…"`, all(html, P.toolsInVersion), [n.full]);
    expectAll(`${name} readonly install notes`, P.readonlyTools.flatMap((re) => all(html, re)), [n.readonly]);
  }
  expectAll('docs.html meta descriptions', all(docs, /(\d+) MCP tools/g), [n.full]);
  expectAll('docs.html "All N tools: M read-only"', all(docs, /All (\d+) tools: (\d+) read-only/g), [n.full, n.readonly]);
  expectAll('docs.html "At a glance"', all(docs, /<em>Tools<\/em><span>(\d+): (\d+) read-only/g), [n.full, n.readonly]);
  expectAll('docs.html readonly install notes', [...all(docs, /only the (\d+) read-only tools/g), ...all(docs, /profile lists (\d+) tools/g)], [n.readonly]);
  expectAll('docs.html "N tools appears in the tools menu"', all(docs, /with (\d+) tools appears/g), [n.full]);
  expectAll('docs.html catalog figcaption', all(docs, /exactly the (\d+) tools documented/g), [n.full]);
  expectAll('docs.html profiles table: readonly', all(docs, /<tr><td><code>readonly<\/code><\/td><td>(\d+)<\/td>/g), [n.readonly]);
  expectAll('docs.html profiles table: payments', all(docs, /<tr><td><code>payments<\/code><\/td><td>(\d+)<\/td>/g), [n.payments]);
  expectAll('docs.html profiles table: full', all(docs, /<tr><td><code>full<\/code> \(default\)<\/td><td>(\d+)<\/td>/g), [n.full]);
  const mainJs = fs.readFileSync(path.join(root, 'site', 'js', 'main.js'), 'utf8');
  const block = mainJs.slice(mainJs.indexOf('const TOOLS = {'), mainJs.indexOf('\n};', mainJs.indexOf('const TOOLS = {')));
  const listed = [...block.matchAll(/^\s+\['([a-z0-9_]+)',/gm)].map((m) => m[1]);
  const missing = prof.full.filter((t) => !listed.includes(t)), extra = listed.filter((t) => !prof.full.includes(t));
  check(`js/main.js catalog lists exactly the ${n.full} tools of the full profile`, listed.length === n.full && !missing.length && !extra.length, `listed ${listed.length}${missing.length ? ` · missing ${missing.join(', ')}` : ''}${extra.length ? ` · extra ${extra.join(', ')}` : ''}`);
  expectAll('developers.html "N MCP tools in the default profile; the readonly profile has M"', all(pages[2][1], /(\d+) MCP tools in the default profile; the <code>readonly<\/code> profile has (\d+)/g), [n.full, n.readonly]);
  expectAll('js/main.js catalog comment', all(mainJs, /Exactly the (\d+) tools registered/g), [n.full]);
}

// Developer pages: preview features are labelled, comparison rows are sourced and dated.
const devPages = pages.slice(2);
{
  const PREVIEW_FLAGS = ['LEEWAY_MCP_APPS', 'LEEWAY_MPP', 'LEEWAY_SIGNER', 'LEEWAY_CIRCLE'];
  for (const [name, html] of devPages) {
    const blocks = html.split(/(?=<article\b|<td\b|<li\b)/);
    const unlabelled = [];
    for (const flag of PREVIEW_FLAGS) for (const b of blocks) if (b.includes(flag) && !/\bPreview\b/.test(b)) unlabelled.push(flag);
    check(`${name}: preview flags carry a "Preview" label`, unlabelled.length === 0, unlabelled.join(', '));
  }
  const compare = pages[3][1];
  const rows = [...compare.matchAll(/<tr\b[^>]*>\s*<th scope="row">([\s\S]*?)<\/tr>/g)];
  const bad = rows.filter((r) => {
    const src = r[1].match(/<td[^>]*class="dv-src"[^>]*>([\s\S]*?)<\/td>/)?.[1] || '';
    const linked = /<a\s[^>]*href=/.test(src);
    return !(linked || /naming only/.test(src)) || (linked && !/<time datetime="\d{4}-\d{2}-\d{2}">/.test(src));
  });
  check(`compare.html: every comparison row has a source and a checked date (${rows.length} rows)`, rows.length > 0 && bad.length === 0, bad.map((r) => r[1].replace(/<[^>]+>/g, '').slice(0, 40)).join('; '));
}

// Radar bot: "takes no payment" only while no price is set; every price on the page once one is.
for (const [name, ok, extra] of checkRadarClaims(readRadarFiles(root))) check(name, ok, ok ? '' : extra);

// Bug bounty page: amounts only from community/bounties/program.json, never invented.
for (const c of checkBreakLeewayFiles(root)) check(c.name, c.ok, c.ok ? '' : c.extra);
// the signed round files may only move forward relative to the base revision (CI passes the target branch; default origin/main)
{ const i = process.argv.indexOf('--base'); for (const c of checkRoundHistory(root, i > 0 ? process.argv[i + 1] : 'origin/main')) check(c.name, c.ok, c.ok ? '' : c.extra); }

// Treasury: numbers only once the public config has an address, and the published ledger must verify.
for (const [name, ok, extra] of checkTreasury(readTreasuryFiles(root))) check(name, ok, extra);

// Docker image: never "published" before a published image exists (the 1.0.0 one was not pushed).
for (const [name, ok, extra] of checkImageClaims(root)) check(name, ok, ok ? '' : extra);
// PyPI: never "on PyPI" (or a bare `pip install leeway-guard`) before a leeway-guard release is there.
for (const [name, ok, extra] of checkPypiClaims(root)) check(name, ok, ok ? '' : extra);
// Consent and analytics: first-party, opt-in, consent.js always before analytics.js, no third-party trackers.
for (const [name, ok, extra] of checkSiteOps(readSiteOpsFiles(root))) check(name, ok, extra);

// Crew Pass: the page shows only what community/crew/config.json says.
for (const [name, ok, extra] of checkCrew(readCrewFiles(root))) check(name, ok, ok ? '' : extra);

// Agent profiles (Crew Pass M5): strict page, verified in the browser, no yield words, profiles only from verified statements.
for (const [name, ok, extra] of await checkAgentPages(readAgentFiles(root))) check(name, ok, ok ? '' : extra);

// No points for holding: season points come only from verifiable actions (owner rule: no hold-to-earn).
for (const [name, ok, extra] of checkNoHoldPoints(readNoHoldFiles(root))) check(name, ok, ok ? '' : extra);

// No holder rewards: no holder rewards, staking, payouts or points for holding (owner decision, 2026-12-09).
for (const [name, ok, extra] of checkNoHolderRewards(readNoHolderRewardsFiles(root))) check(name, ok, ok ? '' : extra);

// Merchant statements: facts about what a seller signed, labelled as a preview, never an endorsement.
for (const [name, ok, extra] of checkMerchantClaims(readMerchantFiles(root))) check(name, ok, ok ? '' : extra);

// Translated homepages: same structure, figures and labels as index.html, hreflang on all, no bigger claims.
for (const [name, ok, extra] of checkI18n(readI18nFiles(root))) check(name, ok, ok ? '' : extra);

// The network checks (npm registry, release downloads) run as one pass. A failure that can only be the version being
// released not visible yet (its npm version, a release asset answering 404) is retried with backoff (site-claims-retry.mjs,
// --retries; CI passes 6), and only while every offline check above passed. Anything else fails at once.
const releaseVersion = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8')).version;
async function networkPass() {
  const out = [];
  const chk = (name, ok, extra = '', retryable = false) => { out.push({ name, ok: Boolean(ok), extra, retryable: Boolean(retryable) }); };
  let registry;
  try {
    const meta = {};
    for (const n of names) {
      const r = await fetch(`https://registry.npmjs.org/${n.replace('/', '%2f')}`, { signal: AbortSignal.timeout(15000) });
      meta[n] = r.ok ? await r.json() : { status: r.status };
    }
    registry = meta;
  } catch (e) {
    return { unreachable: e };
  }

  chk('site has at least one npx install snippet', names.size > 0, [...names].join(', '));
  for (const n of names) {
    const m = registry[n];
    const latest = m?.['dist-tags']?.latest;
    chk(`npm: ${n} exists`, Boolean(latest), latest ? `latest ${latest}` : `HTTP ${m?.status}`);
    if (latest) chk(`npm: ${n}@latest is a real release, not a staged placeholder`, !/stage|placeholder/i.test(latest) && Boolean(m.versions?.[latest]?.bin), latest);
  }
  const main = registry['leeway-mcp'];
  {
    // the try command ships in 1.2.0: until npm has a version at or above it, an npx snippet for it must say so
    const atLeast = (minor) => Object.keys(main?.versions ?? {}).some((v) => { const [a, b] = v.split(/[.-]/).map(Number); return !/-/.test(v) && (a > 1 || (a === 1 && b >= minor)); });
    const tryOut = atLeast(2);
    const newOut = atLeast(4); // the new command and its starter projects ship in 1.4.0
    const v15Out = Object.keys(main?.versions ?? {}).some((v) => { const [x, y] = v.split(/[.-]/).map(Number); return !/-/.test(v) && (x > 1 || (x === 1 && y >= 5)); });
    const V15 = /verify-export|--format ndjson|LEEWAY_SANCTIONS_FILE_SHA256|LEEWAY_SANCTIONS_ON_ERROR|pay_to_seen_for_(?:endpoint|host)|price_over_max_pct|pay_to_changed_days/;
    for (const f of [...fs.readdirSync(path.join(root, 'site')).filter((x) => x.endsWith('.html')), ...translated.map(([x]) => x)]) {
      const html = fs.readFileSync(path.join(root, 'site', f), 'utf8');
      if (/npx\s+(?:-y\s+)?leeway-mcp\s+try\b/.test(html)) chk(`${f}: npx -y leeway-mcp try is marked "available from 1.2.0" until it is on npm`, tryOut || availableFrom(html, '1.2.0'), tryOut ? 'published' : 'not on npm yet');
      if (/npx\s+(?:-y\s+)?leeway-mcp\s+new\b/.test(html)) chk(`${f}: npx -y leeway-mcp new is marked "available from 1.4.0" until it is on npm`, newOut || availableFrom(html, '1.4.0'), newOut ? 'published' : 'not on npm yet');
      // per section (the text between two <section> or <h2>/<h3> openings), so a label elsewhere on the page does not count
      const unlabelled = html.split(/(?=<section\b|<h[23]\b)/).filter((part) => V15.test(part) && !availableFrom(part, '1.5.0'));
      // 11d: "pending" labels for versions npm already has (or a later one)
      const stale = staleNpmLabels(html, main?.versions, { html: true }).map((l) => l.version);
      if (v15Out && /Not in the version on npm today/.test(html)) stale.push('1.5.0 ("Not in the version on npm today")');
      if (main?.versions) chk(`${f}: no "npm publish pending" or "not on npm yet" label for a version npm has`, stale.length === 0, stale.length ? `stale: ${[...new Set(stale)].join(', ')}` : '');
      if (V15.test(html)) chk(`${f}: 1.5.0 features (NDJSON, manifest, verify-export, sanctions pin, Trust Index facts) are marked "available from 1.5.0" until it is on npm`, v15Out || unlabelled.length === 0, v15Out ? 'published' : unlabelled.length ? `${unlabelled.length} unlabelled: ${unlabelled.map((u) => u.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50)).join(' | ')}` : 'not on npm yet');
    }
    // 11e. 1.6.0 to 1.8.0 lab features: labelled per section until a release at or above 1.9.0 is on npm (lab-claims.mjs)
    for (const [name, ok, extra] of checkLabClaims({ pages: readLabPages(root), published: labPublished(main?.versions) })) chk(name, ok, ok ? '' : extra);
    // 11d for the READMEs (the repository's front page and the npm package page)
    if (main?.versions) for (const { name, text } of npmLabelFiles(root).filter((x) => !x.html)) {
      const stale = staleNpmLabels(text, main.versions);
      chk(`${name}: no "npm publish pending" or "not on npm yet" label for a version npm has`, stale.length === 0, stale.map((l) => `${l.version} ("${l.context}")`).join(' | '));
    }
  }
  // Break Leeway reports list: a report is public as fixed only once the release with its fix is on npm
  for (const { file, versions } of reportsReleases(root)) {
    const missing = versions.filter((v) => !main?.versions?.[v]);
    chk(`${file}: every release it names (latest ${versions.at(-1) ?? 'none'}, fixes) is published on npm`, versions.length > 0 && missing.length === 0, missing.length ? `not on npm: ${missing.join(', ')}` : '', onlyReleaseMissing(missing, releaseVersion));
  }
  chk('homepage shows a "latest release" version', Boolean(shown), shown ? `v${shown}` : 'pattern not found');
  if (shown && main?.versions) chk(`homepage v${shown} is published on npm`, Boolean(main.versions[shown]), `npm latest ${main['dist-tags']?.latest}`, onlyReleaseMissing([shown], releaseVersion));
  for (const [name, html] of translated) {
    const v = html.match(HOME_PATTERNS[name].latest)?.[1];
    chk(`${name} shows the same "latest release" version as index.html`, Boolean(v) && v === shown, v ? `v${v} (index.html v${shown})` : 'pattern not found');
  }
  for (const [name, html] of devPages) {
    // Leeway's own versions only (a third-party "v0.1.0" in a source link is not ours).
    const vs = new Set([...html.matchAll(/(?:Developers · |repository at <b>|Leeway )v(\d+\.\d+\.\d+)\b/g)].map((m) => m[1]));
    chk(`${name}: names the Leeway version it describes`, vs.size > 0);
    for (const v of vs) chk(`${name}: v${v} is published on npm`, Boolean(main?.versions?.[v]), `npm latest ${main?.['dist-tags']?.latest}`, onlyReleaseMissing([v], releaseVersion));
  }

  // The Claude Desktop bundle button must never point at a file that is not on GitHub yet.
  const assets = new Set();
  for (const [, html] of pages) for (const m of html.matchAll(/href="([^"]+)"/g)) if (/\.mcpb(?:[?#]|$)|\/releases\/(?:latest\/)?download\//.test(m[1])) assets.add(m[1].replace(/&amp;/g, '&'));
  if (!assets.size) {
    let status = 0;
    try { status = (await fetch(MCPB_URL, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15000) })).status; } catch (e) { status = e.name; }
    console.log(status === 200
      ? `- note: ${MCPB_URL} downloads now; switch the button with node server/scripts/mcpb-button.mjs`
      : `- no downloadable bundle linked yet (the .mcpb button says "coming with the next release"; ${MCPB_URL} answers HTTP ${status})`);
  }
  for (const u of assets) {
    let status = 0;
    try { status = (await fetch(u, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15000) })).status; } catch (e) { status = e.name; }
    chk(`download exists: ${u}`, status === 200, `HTTP ${status}`, releaseAssetPending(u, status));
  }
  return { results: out };
}
let unreachable = null;
const { results: netResults, attempts } = await retryTransient(async () => {
  const r = await networkPass();
  if (r.unreachable) { unreachable = r.unreachable; return []; }
  return r.results;
}, { tries: failed ? 1 : retriesArg(process.argv), delays: retryDelaysArg(process.argv), log: (line) => console.log(line) });
if (unreachable) {
  if (allowOffline) { console.log(`- npm registry unreachable (${unreachable.name}), skipped`); process.exit(failed ? 1 : 0); }
  console.log(`✕ npm registry unreachable: ${unreachable.message}`); process.exit(1);
}
for (const r of netResults) check(r.name, r.ok, r.extra);
if (attempts > 1) console.log(`- network checks: ${attempts} tries`);

console.log(failed ? `\n${failed} site claim(s) do not match npm` : '\nsite claims match npm');
process.exitCode = failed ? 1 : 0;
