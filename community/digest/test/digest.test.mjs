// Leeway Week digest tests (offline). Fixture repositories in memory (memorySource) and one real temporary git repo for
// gitSource and the CLI; a fake fetch for the npm registry. Covers: a week with a release, a week without, burns present
// and absent, unsigned / foreign-signed / signed Break Leeway files, X and Telegram length limits, HTML escaping, and
// "on npm" only when npm's latest dist-tag is that version (mismatch and --offline leave the claim out).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { burnSummary } from '../../burns/snapshot.mjs';
import { GENESIS, checkScoreboard, publicKeyB64, signDoc } from '../../bounty/lib.mjs';
import { withManifest } from '../../rewards/lib.mjs';
import {
  FORBIDDEN, TG_CAPTION, TG_MESSAGE, X_LIMIT, assertWording, buildDigest, changelogHeadings, claimsMarkdown, classify, commitArea, gitSource,
  keyFingerprint, memorySource, parseWeek, releaseSummary, roadmapNow, seriesNumber, shorten, weekDates, wordingProblem, xLength,
} from '../lib.mjs';
import { main } from '../digest.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

/* ---------- fixture repository ---------- */

const owner = crypto.generateKeyPairSync('ed25519');
const stranger = crypto.generateKeyPairSync('ed25519');
const PUB = publicKeyB64(owner.publicKey);
const program = withManifest({
  kind: 'security-round-program', id: 'round-1', program: 'break-leeway', start: '2026-12-15T14:00:00Z', end: '2026-12-29T14:00:00Z',
  points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: '3', second: '2', third: '1' },
  eligibility: { minAccountAgeDays: 30 }, scope: ['leeway-mcp on npm'], token: '0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986', chainId: 4663, decimals: 18, disclosureDays: 90,
});
const row = (rank, handle, points, counts) => ({ rank, handle, points, counts: { critical: 0, high: 0, medium: 0, low: 0, ...counts }, fixed: 0, pending: Object.values(counts).reduce((a, b) => a + b, 0), advisories: [], tiebreakAt: null });
const board = (seq, updatedAt, rows, prev = GENESIS) => withManifest({ kind: 'security-round-scoreboard', id: 'round-1', seq, updatedAt, final: false, reason: null, programManifest: program.manifest, rows, prevManifest: prev });
const board1 = board(1, '2026-12-16T10:00:00Z', [row(1, '@alice', 40, { high: 1 }), row(2, '@bob', 15, { medium: 1 })]);
const board2 = board(2, '2026-12-23T10:00:00Z', [row(1, '@bob', 55, { high: 1, medium: 1 }), row(2, '@alice', 40, { high: 1 }), row(3, '@carol', 5, { low: 1 })], board1.manifest);
check('fixture scoreboards pass checkScoreboard', !checkScoreboard(board1, program).length && !checkScoreboard(board2, program).length, JSON.stringify(checkScoreboard(board2, program)));
const sig = (doc, key = owner.privateKey) => JSON.stringify(signDoc(doc, key));
const J = (o) => JSON.stringify(o, null, 2);
const siteRound = (b) => J({ id: 'round-1', ownerPublicKey: PUB, program, scoreboard: b, winners: null, sigs: {} });

const W = 10n ** 18n;
const burn = (n, time, whole) => ({ n, block: 1000 + n, time, amount: (BigInt(whole) * W + 123n).toString(), tx: '0x' + String(n).padStart(64, 'a'), from: '0x' + 'b'.repeat(40) });
const BURNS = [burn(1, '2026-12-03T18:20:40Z', 10_000_000), burn(2, '2026-12-15T09:00:00Z', 1_500_000), burn(3, '2026-12-19T23:59:59Z', 250_000), burn(4, '2026-12-22T01:00:00Z', 5)];
const burnsDoc = (rows, updatedAt) => J({ token: '0x5be2', totalSupply: (1_000_000_000n * W).toString(), burned: rows.reduce((s, b) => s + BigInt(b.amount), 0n).toString(), count: rows.length, updatedAt, burns: rows });

const CHANGELOG_A = `# Changelog

## Server

### Unreleased
- work

### 1.9.0 · Older (2026-12-02)
- old

## Leeway Guard (browser extension)

### 0.4.0 (built, not uploaded to the stores)
- old guard
`;
const CHANGELOG_B = CHANGELOG_A
  .replace('### Unreleased\n- work\n', '### Unreleased\n\n### 2.0.0 · Fences <b> & "quotes" (preview) (2026-12-16)\n- **New thing.** text\n')
  .replace('## Leeway Guard (browser extension)\n', '## Leeway Guard (browser extension)\n\n### 0.5.0 (built, not uploaded to the stores)\n- guard\n');
const ROADMAP = `# Roadmap

## Shipped ✅
### 0.1 ✅

## Now 🔨
### 2.0 · Fences ✅ (on npm)
### 2.1 · Spend caps: per agent, per day 🔨
### Distribution: be where developers look 🔨
### Measurement 🔨

## Next 🧭
### Not now 🧭
`;
const metrics = (week, stars, dl) => J({ schema: 1, week, metrics: [{ id: 'github.stars', value: stars, api: 'https://api.github.com/repos/x/y', fetchedAt: '2026-12-14T06:17:00Z' }, { id: 'npm.weeklyDownloads', value: dl, api: 'https://api.npmjs.org/x', fetchedAt: '2026-12-14T06:17:00Z' }] });
const CONFIG = (pub = PUB) => J({ program: 'break-leeway', ownerPublicKey: pub, roundsDir: 'rounds' });

const base = {
  'CHANGELOG.md': CHANGELOG_A, 'docs/ROADMAP.md': ROADMAP, 'site/metrics/latest.json': metrics('2026-W50', 3, null),
  'community/bounty/config.json': CONFIG(), 'community/bounty/rounds/round-1-program.json': J(program), 'community/bounty/rounds/round-1-program.json.sig': sig(program),
  'site/break-leeway/round-1.json': siteRound(null), 'site/token/burns.json': burnsDoc(BURNS.slice(0, 1), '2026-12-10T00:00:00Z'),
};
/** Snapshots: start of W51 state, then the W51 commits, then W52 commits. `over` patches files of every snapshot. */
function fixture(over = {}, drop = []) {
  const patch = (files) => { const f = { ...files, ...over }; for (const p of drop) delete f[p]; return f; };
  let files = { ...base };
  const snaps = [];
  const commit = (rev, at, subject, changed, edits = {}, author = 'Leeway') => { files = { ...files, ...edits }; snaps.push({ rev, at, subject, changed, author, files: patch(files) }); };
  commit('a000001', '2026-12-10T12:00:00Z', 'Initial state', ['README.md']);
  commit('b000001', '2026-12-14T08:00:00Z', 'Server: add spend fences for agents', ['server/src/fence.js', 'server/test/fence.js']);
  commit('b000002', '2026-12-14T09:00:00Z', 'Weekly public metrics: 2026-W51', ['site/metrics/latest.json'], { 'site/metrics/latest.json': metrics('2026-W51', 7, null) }, 'github-actions[bot]');
  commit('b000003', '2026-12-15T10:00:00Z', 'Guard: harden the Permit2 decoder against spoofed spenders', ['extension/lib/permit.js']);
  commit('b000004', '2026-12-15T11:00:00Z', 'Release 2.0.0: changelog, notes', ['CHANGELOG.md', 'docs/releases/v2.0.0.md'], { 'CHANGELOG.md': CHANGELOG_B, 'docs/releases/v2.0.0.md': '# 2.0.0' });
  commit('b000005', '2026-12-16T10:00:00Z', 'Round 1 scoreboard 1', ['community/bounty/rounds/round-1-scoreboard.json'], { 'community/bounty/rounds/round-1-scoreboard.json': J(board1), 'community/bounty/rounds/round-1-scoreboard.json.sig': sig(board1), 'site/break-leeway/round-1.json': siteRound(board1) });
  commit('b000006', '2026-12-17T10:00:00Z', 'Site: fix the <script> & "metrics" card | pipes', ['site/metrics.html']);
  commit('b000007', '2026-12-17T11:00:00Z', 'Burn ledger and supply endpoints refreshed from chain', ['site/token/burns.json'], { 'site/token/burns.json': burnsDoc(BURNS.slice(0, 3), '2026-12-20T01:00:00Z') });
  commit('b000008', '2026-12-18T10:00:00Z', 'Community: new APY page for holders', ['community/x/page.mjs']);
  commit('b000009', '2026-12-18T11:00:00Z', 'Merge feat/x into main', ['server/src/a.js']);
  commit('b000010', '2026-12-19T10:00:00Z', 'docs: add the fences tutorial', ['docs/FENCES.md']);
  commit('c000001', '2026-12-22T10:00:00Z', 'Docs: typo', ['docs/FENCES.md']);
  commit('c000002', '2026-12-23T10:00:00Z', 'Round 1 scoreboard 2', ['community/bounty/rounds/round-1-scoreboard.json'], { 'community/bounty/rounds/round-1-scoreboard.json': J(board2), 'community/bounty/rounds/round-1-scoreboard.json.sig': sig(board2), 'site/break-leeway/round-1.json': siteRound(board2), 'site/token/burns.json': burnsDoc(BURNS, '2026-12-27T00:00:00Z') });
  commit('c000003', '2026-12-24T10:00:00Z', 'Server: fix a crash in the ledger export', ['server/src/ledger.js']);
  return memorySource(snaps);
}
// the fixture owner key is a test key: pin it (the default pin is the real owner key, see z-findings.test.mjs)
const PIN = keyFingerprint(PUB);
const build = (o) => buildDigest({ ownerKeyPin: PIN, ...o });
const NOW = Date.parse('2027-01-05T00:00:00Z');
const NPM_OK = { mode: 'ok', latest: '2.0.0', checkedAt: '2027-01-05T00:00:00Z' };
const all = (d) => [...d.x, d.telegram.text].join('\n');
const shape = (d, name) => {
  check(`${name}: 3 to 5 X posts`, d.x.length >= 3 && d.x.length <= 5, String(d.x.length));
  check(`${name}: every X post within 280 (links as 23)`, d.x.every((p) => xLength(p) <= X_LIMIT), d.x.map(xLength).join(','));
  check(`${name}: X posts numbered i/n`, d.x.every((p, i) => p.startsWith(`${i + 1}/${d.x.length} `)));
  check(`${name}: Telegram within its limit`, d.telegram.text.length <= d.telegram.limit);
  check(`${name}: no forbidden wording`, !wordingProblem(all(d).replace(/<[^>]+>/g, '')));
};

/* ---------- weeks, lengths, wording ---------- */

check('W50 is Leeway Week #1, Dec 7–13, 2026', seriesNumber('2026-W50') === 1 && weekDates('2026-W50') === 'Dec 7–13, 2026');
check('a week across months and years', weekDates('2026-W49') === 'Nov 30 – Dec 6, 2026' && weekDates('2026-W53') === 'Dec 28, 2026 – Jan 3, 2027');
check('weeks before the series have no number', seriesNumber('2026-W49') === null);
check('bad weeks are refused', throws(() => parseWeek('2026-W54')) && throws(() => parseWeek('2026-50')) && throws(() => parseWeek('2027-W53')));
check('xLength: a link counts 23', xLength('see https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ROADMAP.md') === 4 + 23 && xLength('leeway.icu/token.html.') === 24);
check('xLength: emoji and ellipsis count 2, Latin 1', xLength('ab🔥…') === 6 && xLength('·–') === 2);
check('wording: no yield, earn, APY, prices, $ amounts', ['APY here', 'earn more', 'a price', 'only $5', 'staking', 'audited'].every((t) => FORBIDDEN.test(t)) && !FORBIDDEN.test('learn the yearning'));
check('assertWording throws on forbidden words', throws(() => assertWording('earn yield', 'x'), /forbidden/));
check('classify: security, fix, feature, none', classify('harden the decoder') === 'security' && classify('fix a crash') === 'fix' && classify('add fences') === 'feature' && classify('rename a file') === null);
check('commitArea: majority of files, CHANGELOG ignored', commitArea(['CHANGELOG.md', 'CHANGELOG.md', 'extension/a.js']) === 'guard' && commitArea(['.github/x.yml']) === null);
check('shorten cuts at a natural break', shorten('Harden idempotency keys after an internal review: fail-closed store, commit first', 60) === 'Harden idempotency keys after an internal review');
check('changelog headings: date, status, products', (() => { const h = changelogHeadings(CHANGELOG_B); const s = h.find((x) => x.version === '2.0.0'); const g = h.find((x) => x.version === '0.5.0'); return s.date === '2026-12-16' && s.title.includes('(preview)') && g.product === 'guard' && /built/.test(g.status) && !h.some((x) => /unreleased/i.test(x.line)); })());
check('roadmap Now: open items only, in order, without status', JSON.stringify(roadmapNow(ROADMAP).map((n) => n.title)) === JSON.stringify(['2.1 · Spend caps', 'Distribution', 'Measurement']));
check('release summary collapses many versions', releaseSummary([1, 2, 3, 4].map((i) => ({ product: 'server', version: `1.${i}.0`, title: '', onNpm: i === 4 })))[0] === 'Leeway 1.1.0 → 1.4.0 (4 releases; 1.4.0 on npm)');

/* ---------- a week with a release ---------- */

{
  const d = build({ source: fixture(), week: '2026-W51', now: NOW, npm: NPM_OK });
  shape(d, 'W51');
  check('W51: label and dates', d.label === 'Leeway Week #2' && d.dates === 'Dec 14–20, 2026' && d.inProgress === false);
  const srv = d.releases.find((r) => r.version === '2.0.0'), g = d.releases.find((r) => r.version === '0.5.0');
  check('W51: the dated server release is in, the older one is not', !!srv && !d.releases.some((r) => r.version === '1.9.0'));
  check('W51: the undated Guard heading is dated by the commit that added it', g && g.introducedBy?.sha === 'b000004');
  check('W51: Guard 0.4.0 (already there at the start) is not shipped again', !d.releases.some((r) => r.version === '0.4.0'));
  check('W51: 2.0.0 on npm (npm latest is 2.0.0)', srv.onNpm && d.x[0].includes('on npm') && d.telegram.text.includes('on npm'));
  check('W51: Guard is "built, not in the stores yet"', d.x[0].includes('not in the stores yet') && !/Guard 0\.5\.0[^\n]*on npm/.test(all(d)));
  check('W51: preview stays a preview', d.telegram.text.includes('(preview)'));
  check('W51: release notes link', d.telegram.text.includes('docs/releases/v2.0.0.md'));
  check('W51: Telegram escapes the CHANGELOG title', d.telegram.text.includes('Fences &lt;b&gt; &amp; &quot;quotes&quot;') && !d.telegram.text.includes('<b> &'));
  check('W51: Telegram escapes commit subjects', d.telegram.text.includes('&lt;script&gt; &amp; &quot;metrics&quot;') && !d.telegram.text.includes('<script>'));
  const subj = d.git.highlights.map((h) => h.subject);
  check('W51: at most 6 highlights, no bots, merges or forbidden words', subj.length <= 6 && !subj.some((s) => /Weekly public metrics|Merge|APY|Burn ledger/.test(s)), subj.join(' | '));
  check('W51: highlights span areas (server, guard, site, docs)', ['server', 'guard', 'site', 'docs'].every((a) => d.git.highlights.some((h) => h.area === a)), d.git.highlights.map((h) => h.area).join());
  check('W51: commit counts by area (bot and merge excluded)', d.git.byArea.server === 1 && d.git.byArea.guard === 1 && d.git.counted === 7, JSON.stringify(d.git.byArea) + d.git.counted);
  const bw = burnSummary({ burned: (BigInt(BURNS[1].amount) + BigInt(BURNS[2].amount)).toString(), totalSupply: (1_000_000_000n * W).toString(), count: 2 });
  check('W51: burns of the week through burnSummary (2 burns, whole tokens)', d.burns.week.count === 2 && d.burns.week.tokens === bw.tokens && bw.tokens === '1,750,000' && all(d).includes('1,750,000 $LEEWAY burned this week in 2 burns'));
  check('W51: running total at the week end (3 burns, half-up percent)', d.burns.total.count === 3 && d.burns.total.tokens === '11,750,000' && d.burns.total.pct === '1.18%', JSON.stringify(d.burns.total));
  check('W51: Break Leeway open with the signed scoreboard', d.breakLeeway.status === 'open' && /open until Dec 29, 14:00 UTC/.test(d.breakLeeway.headline) && /#1 alice \(40 pts\)/.test(d.breakLeeway.detail));
  check('W51: GitHub handles are never X mentions', !d.x.some((p) => /@(alice|bob|carol)/.test(p)));
  check('W51: metrics: stars posted, unknown downloads not posted', all(d).includes('7 GitHub stars') && !/npm downloads/.test(all(d)) && d.claims.some((c) => /unknown \(not posted\)/.test(c.claim)));
  check('W51: next from the roadmap, in order', /Next, in roadmap order:\n• 2\.1 · Spend caps\n• Distribution\n• Measurement/.test(d.x[d.x.length - 1]));
  const md = claimsMarkdown(d.claims);
  check('W51: claims trace to commits, txs and files', /commit subject of b000003/.test(md) && md.includes(`tx ${BURNS[1].tx}`) && /CHANGELOG\.md @ b000010/.test(md) && /registry\.npmjs\.org.*latest = 2\.0\.0/.test(md) && /round-1-scoreboard\.json @ b000010 .*signature verified/.test(md));
  check('W51: claims table escapes pipes', md.includes('\\| pipes'));
  check('W51: card data for the creative', d.card.label === 'Leeway Week #2' && d.card.shipped.length >= 1 && d.card.shipped.length <= 4 && d.card.burned.pct === '1.18%' && d.card.next.length === 3);
}

/* ---------- npm: mismatch and offline leave the claim out ---------- */

{
  const mismatch = build({ source: fixture(), week: '2026-W51', now: NOW, npm: { mode: 'ok', latest: '1.9.9' } });
  check('npm mismatch: no "on npm" anywhere', !/on npm/.test(all(mismatch)) && !mismatch.claims.some((c) => /on npm/.test(c.claim) && !/^No/.test(c.claim)));
  shape(mismatch, 'npm mismatch');
  const off = build({ source: fixture(), week: '2026-W51', now: NOW, npm: { mode: 'offline' } });
  check('offline: no "on npm", and the claims say why', !/on npm/.test(all(off)) && off.claims.some((c) => c.claim === 'No "on npm" claim' && /--offline/.test(c.source)));
  const down = build({ source: fixture(), week: '2026-W51', now: NOW, npm: { mode: 'unknown' } });
  check('registry unreachable: no "on npm", a warning', !/on npm/.test(all(down)) && down.warnings.some((w) => /npm registry/.test(w)));
}

/* ---------- a week without a release ---------- */

{
  const d = build({ source: fixture(), week: '2026-W52', now: NOW, npm: NPM_OK });
  shape(d, 'W52');
  check('W52: no release; commits counted without chores', d.releases.length === 0 && d.x[0].includes('No release this week; 2 commits on main.'), d.x[0]);
  check('W52: leaderboard moves from the previous signed board', /bob #2 → #1/.test(d.breakLeeway.changeLine) && /alice #1 → #2/.test(d.breakLeeway.changeLine) && /carol new at #3/.test(d.breakLeeway.changeLine));
  check('W52: one small burn, whole tokens', d.burns.week.count === 1 && d.burns.week.tokens === '5' && d.burns.total.count === 4);
  const live = build({ source: fixture(), week: '2026-W52', now: Date.parse('2026-12-22T12:00:00Z'), npm: NPM_OK });
  check('W52 while running: "so far" wording and only what happened yet', live.inProgress && /No release so far this week; 0 commits|Nothing new on main yet this week/.test(live.x[0]) && live.burns.week.count === 0 && /No burns this week so far/.test(live.x.join('\n')), live.x[0]);
}

/* ---------- burns absent ---------- */

{
  const d = build({ source: fixture({}, ['site/token/burns.json']), week: '2026-W51', now: NOW, npm: NPM_OK });
  shape(d, 'no burns file');
  check('no burns file: no burn post, a claims row says so', !/burn/i.test(d.x.join('\n')) && !/Burned/.test(d.telegram.text) && d.claims.some((c) => c.claim === 'Burns: not posted') && d.burns === null);
  const broken = build({ source: fixture({ 'site/token/burns.json': '{"burns":[{"amount":"x"}]}' }), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('malformed burns: not posted, with a warning', broken.burns === null && broken.warnings.some((w) => /burns/.test(w)));
}

/* ---------- Break Leeway: unsigned, absent, foreign key ---------- */

{
  const unsigned = build({ source: fixture({}, ['community/bounty/rounds/round-1-program.json.sig']), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('unsigned program: "not open yet", "no scores yet"', unsigned.breakLeeway.status === 'soon' && /not open yet/.test(unsigned.breakLeeway.headline) && /No scores yet/.test(unsigned.breakLeeway.detail) && unsigned.warnings.some((w) => /signature/.test(w)));
  check('unsigned program: the scoreboard is ignored too', !/alice|bob/.test(all(unsigned)));
  const absent = build({ source: fixture({}, ['community/bounty/rounds/round-1-program.json', 'community/bounty/rounds/round-1-program.json.sig']), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('absent program: "not open yet"', absent.breakLeeway.status === 'soon' && /not open yet/.test(absent.x.join('\n')));
  const foreign = build({ source: fixture({ 'community/bounty/rounds/round-1-program.json.sig': sig(program, stranger.privateKey) }), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('program signed by another key: "not open yet"', foreign.breakLeeway.status === 'soon');
  const unpinned = build({ source: fixture({ 'community/bounty/config.json': CONFIG(null) }), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('no pinned owner key: "not open yet"', unpinned.breakLeeway.status === 'soon');
  const before = build({ source: fixture(), week: '2026-W51', now: Date.parse('2026-12-14T12:00:00Z'), npm: NPM_OK });
  check('before the window: opens <date>, no scores yet', before.breakLeeway.status === 'upcoming' && /opens Dec 15, 14:00 UTC/.test(before.breakLeeway.headline) && /No scores yet/.test(before.breakLeeway.detail));
  const tampered = build({ source: fixture({ 'community/bounty/rounds/round-1-scoreboard.json': J({ ...board1, rows: [row(1, '@mallory', 40, { high: 1 })] }) }), week: '2026-W51', now: NOW, npm: NPM_OK });
  check('tampered scoreboard: ignored ("no scores yet")', !/mallory/.test(all(tampered)) && /No scores yet/.test(tampered.breakLeeway.detail));
}

/* ---------- length limits ---------- */

{
  const long = 'Server: ' + 'add a very long feature description with many words '.repeat(6);
  const many = {};
  let cl = CHANGELOG_A;
  for (let i = 1; i <= 30; i++) cl = cl.replace('### Unreleased\n', `### Unreleased\n\n### 3.${i}.0 · ${'Long title words '.repeat(8)}(2026-12-16)\n`);
  many['CHANGELOG.md'] = cl;
  const snaps = [{ rev: 'z0', at: '2026-12-10T00:00:00Z', subject: 'start', changed: ['README.md'], files: { ...base } }];
  for (let i = 1; i <= 40; i++) snaps.push({ rev: `z${i}`, at: `2026-12-${String(14 + (i % 6)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00Z`, subject: `${long} <&> ${i}`, changed: [['server/a.js', 'extension/a.js', 'site/a.html', 'community/a.mjs', 'docs/a.md'][i % 5]], files: { ...base, ...many, 'site/token/burns.json': burnsDoc(Array.from({ length: 30 }, (_, k) => burn(k + 1, `2026-12-15T${String(k % 24).padStart(2, '0')}:00:00Z`, 1000 + k)), '2026-12-21T00:00:00Z') } });
  const src = memorySource(snaps);
  const d = build({ source: src, week: '2026-W51', now: NOW, npm: { mode: 'ok', latest: '3.30.0' } });
  shape(d, 'long week');
  check('long week: Telegram message within 4096', d.telegram.text.length <= TG_MESSAGE && d.telegram.limit === TG_MESSAGE, String(d.telegram.text.length));
  check('long week: many releases collapse on X', /3\.1\.0 → 3\.30\.0 \(30 releases; 3\.30\.0 on npm\)/.test(d.x[0]), d.x[0]);
  const c = build({ source: src, week: '2026-W51', now: NOW, npm: { mode: 'ok', latest: '3.30.0' }, caption: true });
  check('caption mode: Telegram within 1024', c.telegram.text.length <= TG_CAPTION && c.telegram.limit === TG_CAPTION && c.telegram.mode === 'caption', String(c.telegram.text.length));
  check('caption mode: still names the release and the burns', /3\.30\.0/.test(c.telegram.text) && /Burned/.test(c.telegram.text));
}

/* ---------- a real git repository and the CLI ---------- */

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-digest-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const g = (args, date) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', env: { ...process.env, ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) } });
  const write = (files) => { for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), c); } };
  g(['init', '-q', '-b', 'main']);
  write(base); g(['add', '-A']); g(['commit', '-q', '-m', 'Initial state'], '2026-12-10T12:00:00Z');
  write({ 'server/src/fence.js': '1' }); g(['add', '-A']); g(['commit', '-q', '-m', 'Server: add spend fences for agents'], '2026-12-14T08:00:00Z');
  write({ 'CHANGELOG.md': CHANGELOG_B, 'docs/releases/v2.0.0.md': '# 2.0.0' }); g(['add', '-A']); g(['commit', '-q', '-m', 'Release 2.0.0: changelog, notes'], '2026-12-15T11:00:00Z');
  write({ 'site/token/burns.json': burnsDoc(BURNS.slice(0, 3), '2026-12-20T01:00:00Z') }); g(['add', '-A']); g(['commit', '-q', '-m', 'Burn ledger and supply endpoints refreshed from chain'], '2026-12-20T02:00:00Z');
  const src = gitSource({ root: repo, ref: 'main' });
  const w = parseWeek('2026-W51');
  const startRev = src.revBefore(w.start), endRev = src.revBefore(w.end);
  check('gitSource: revisions before the week and at its end', startRev && endRev && startRev !== endRev && src.read(startRev, 'CHANGELOG.md') === CHANGELOG_A && src.read(endRev, 'CHANGELOG.md') === CHANGELOG_B);
  check('gitSource: a missing file reads as null', src.read(endRev, 'nope.txt') === null);
  const cs = src.commits(w.start, w.end);
  check('gitSource: commits of the week with files', cs.length === 3 && cs.some((c) => c.subject.startsWith('Server: add') && c.files.includes('server/src/fence.js')));
  const intro = src.introducedBy('### 0.5.0 (built, not uploaded to the stores)', w.start, w.end, 'CHANGELOG.md');
  check('gitSource: the commit that added a heading', intro && cs.find((c) => c.subject.startsWith('Release')).sha === intro.sha);

  const fakeFetch = (latest) => async (url) => { if (String(url).startsWith('https://registry.npmjs.org/')) return new Response(JSON.stringify({ latest }), { status: 200 }); throw new Error(`unexpected fetch ${url}`); };
  const run = async (argv, latest = '2.0.0') => { const o = [], e = []; const code = await main(argv, { root: repo, now: NOW, env: { LEEWAY_OWNER_KEY_SHA256: PIN }, fetchImpl: fakeFetch(latest), out: (s) => o.push(s), err: (s) => e.push(s) }); return { code, out: o.join('\n'), err: e.join('\n') }; };
  const outDir = path.join(tmp, 'out');
  const r1 = await run(['--week', '2026-W51', '--ref', 'main', '--out', outDir]);
  check('CLI: text output with the thread, Telegram and claims', r1.code === 0 && /===== X thread/.test(r1.out) && /===== Telegram/.test(r1.out) && /\| # \| Claim \| Source \|/.test(r1.out), r1.err);
  check('CLI: npm latest matches: "on npm"', /Leeway 2\.0\.0[^\n]*on npm/.test(r1.out));
  check('CLI: --out writes the four files', ['digest.json', 'x-thread.txt', 'telegram.html', 'claims.md'].every((f) => fs.existsSync(path.join(outDir, f))) && JSON.parse(fs.readFileSync(path.join(outDir, 'digest.json'), 'utf8')).week === '2026-W51');
  const r2 = await run(['--week', '2026-W51', '--ref', 'main', '--json'], '1.0.0');
  const j = JSON.parse(r2.out);
  check('CLI: --json, npm mismatch omits "on npm"', r2.code === 0 && j.week === '2026-W51' && !j.x.join('\n').includes('on npm') && !j.telegram.text.includes('on npm'));
  const r3 = await run(['--week', '2026-W51', '--ref', 'main', '--offline', '--json']);
  check('CLI: --offline never reads the registry', r3.code === 0 && JSON.parse(r3.out).npm.mode === 'offline');
  const r4 = await run(['--week', '2026-W99']);
  check('CLI: a bad week exits 1', r4.code === 1 && /ISO week/.test(r4.err));
  const r5 = await run(['--week', '2026-W51', '--ref', 'main', '--caption', '--json']);
  check('CLI: --caption fits 1024', JSON.parse(r5.out).telegram.text.length <= TG_CAPTION);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
