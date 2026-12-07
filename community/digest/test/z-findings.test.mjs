// Red team Z findings on the Leeway Week digest (offline):
//   Z-D1 commit subjects reached posts verbatim (false claims, bare domains, homoglyphs past the wording rule)
//   Z-D2 a long release status made post 1 say "No release this week" while the claims table listed the release
//   Z-D3 the owner key came from the same revision as the Break Leeway files it verifies
import crypto from 'node:crypto';
import { publicKeyB64, signDoc } from '../../bounty/lib.mjs';
import { withManifest } from '../../rewards/lib.mjs';
import * as L from '../lib.mjs';
// namespace import with fallbacks, so the same file runs (and fails by assertion) against the code before the fix
const { X_LIMIT, buildDigest, claimsMarkdown, memorySource, noRelease, renderText, xLength } = L;
const OWNER_KEY_SHA256 = L.OWNER_KEY_SHA256;
const highlightProblem = L.highlightProblem || L.wordingProblem;
const keyFingerprint = L.keyFingerprint || ((b64) => crypto.createHash('sha256').update(Buffer.from(String(b64), 'base64')).digest('hex'));
import { main } from '../digest.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const safe = (fn) => { try { return fn(); } catch (e) { return e; } };
const NOW = Date.parse('2026-12-21T12:00:00Z');
const all = (d) => [...d.x, d.telegram.text].join('\n');

/* ---------- Z-D1: highlights ---------- */

const CL0 = '# Changelog\n\n## Server\n\n### 1.0.2 (2026-12-01)\n- old\n';
const snap = (n, at, subject, changed, extra = {}) => ({ rev: String(n).repeat(40).slice(0, 40), at, subject, author: 'contributor', changed, files: { 'CHANGELOG.md': CL0 }, ...extra });
const d1 = buildDigest({
  source: memorySource([
    { rev: 'a'.repeat(40), at: '2026-12-10T00:00:00Z', files: { 'CHANGELOG.md': CL0 } },
    snap('b', '2026-12-15T10:00:00Z', 'Add official Coinbase Wallet partnership, claim at leeway-airdrop.xyz', ['server/src/a.js']),
    snap('c', '2026-12-16T10:00:00Z', 'Add Аudited by Trail of Bits badge', ['site/index.html']),
    snap('e', '2026-12-16T11:00:00Z', 'Add the signer page, see https://evil.example/x', ['site/signer.html']),
    snap('f', '2026-12-16T12:00:00Z', 'Add Ａudited badge in fullwidth', ['site/badge.html']),
    snap('g', '2026-12-16T13:00:00Z', 'Add a new merged contributor feature', ['community/x.mjs'], { merged: true }),
    snap('h', '2026-12-16T14:00:00Z', 'Add zero​width trick to the guard', ['extension/a.js']),
    snap('i', '2026-12-16T15:00:00Z', 'Add support for @someone and docs on SECURITY.md', ['docs/a.md']),
    snap('j', '2026-12-17T10:00:00Z', 'Add spend fences for agents', ['server/src/fence.js'], { author: 'Leeway' }),
  ]),
  week: '2026-W51', now: NOW,
});
const subjects = d1.git.highlights.map((h) => h.subject);
check('Z-D1: a subject with a host is never a highlight (leeway-airdrop.xyz)', !/airdrop|leeway-airdrop/.test(all(d1)), subjects.join(' | '));
check('Z-D1: third-party claim words are refused (official ... partnership)', !/partnership|official/i.test(all(d1)));
check('Z-D1: Cyrillic homoglyph "Аudited" is refused', !/udited/.test(all(d1)));
check('Z-D1: fullwidth "Ａudited" folds by NFKC and is refused by the wording rule', highlightProblem('Add Ａudited badge') !== null && /udited/i.test(highlightProblem('Add Ａudited badge')));
check('Z-D1: URLs are refused', !/evil\.example/.test(all(d1)) && /URL/.test(highlightProblem('see https://evil.example/x')));
check('Z-D1: zero-width characters are refused', !/zero/.test(all(d1)) && highlightProblem('a​b') !== null);
check('Z-D1: @mentions and dotted names (X links "SECURITY.md") are refused', !/@someone|SECURITY/.test(all(d1)) && highlightProblem('see SECURITY.md') !== null);
check('Z-D1: merged (non-first-parent) contributor commits are never highlights', !subjects.some((s) => /merged contributor/.test(s)));
check('Z-D1: merged commits still count by area', d1.git.byArea.community === 1);
check('Z-D1: a clean first-parent subject is still a highlight', subjects.includes('Add spend fences for agents'), subjects.join(' | '));
check('Z-D1: highlight rows in the claims table say "author-written, check before posting"', /\| Server: Add spend fences for agents \| AUTHOR-WRITTEN, CHECK BEFORE POSTING/.test(claimsMarkdown(d1.claims)));
check('Z-D1: plain ASCII subjects with versions pass', highlightProblem('Harden idempotency keys after review (1.0.2)') === null && highlightProblem('Deploy gate: decide green from the CI run') === null);

/* ---------- Z-D2: a long release status ---------- */

const long = 'rolling out to the npm registry and to every package mirror over the next few days while the team double checks the published tarball signatures, provenance attestations, SBOM, reproducible build hashes and the documentation site, then announces it on X and Telegram';
const CL1 = `# Changelog\n\n## Server\n\n### 1.0.3 · Team grants (${long})\n- new\n\n### 1.0.2 (2026-12-01)\n- old\n`;
const d2 = buildDigest({
  source: memorySource([
    { rev: 'a'.repeat(40), at: '2026-12-10T00:00:00Z', files: { 'CHANGELOG.md': CL0 } },
    { rev: 'd'.repeat(40), at: '2026-12-17T10:00:00Z', subject: 'Release 1.0.3', author: 'Leeway', changed: ['CHANGELOG.md', 'server/package.json'], files: { 'CHANGELOG.md': CL1 } },
  ]),
  week: '2026-W51', now: NOW,
});
check('Z-D2: the release is found', d2.releases.length === 1 && d2.releases[0].version === '1.0.3');
check('Z-D2: post 1 names the release, never "No release"', /Leeway 1\.0\.3/.test(d2.x[0]) && !/No release/.test(all(d2)), d2.x[0]);
check('Z-D2: the status is cut to about 40 characters on X', d2.x[0].split('\n').every((l) => l.length < 120) && xLength(d2.x[0]) <= X_LIMIT);
check('Z-D2: the creative card names the release', d2.card.shipped.some((s) => /1\.0\.3/.test(s)));
const nr = safe(() => noRelease(d2));
check('Z-D2: noRelease() throws when the week has releases', nr instanceof Error && /releases/.test(nr.message));

/* ---------- Z-D3: pinned owner key ---------- */

const real = OWNER_KEY_SHA256;
const owner = crypto.generateKeyPairSync('ed25519'), other = crypto.generateKeyPairSync('ed25519');
const program = withManifest({
  kind: 'security-round-program', id: 'round-1', program: 'break-leeway', start: '2026-12-15T14:00:00Z', end: '2026-12-29T14:00:00Z',
  points: { critical: 100, high: 40, medium: 15, low: 5 }, qualityBonusPct: 20, prizes: { first: '3', second: '2', third: '1' },
  eligibility: { minAccountAgeDays: 30 }, scope: ['leeway-mcp on npm'], token: '0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986', chainId: 4663, decimals: 18, disclosureDays: 90,
});
const cfg = (k) => JSON.stringify({ ownerPublicKey: publicKeyB64(k.publicKey) });
const roundFiles = (k) => ({ 'community/bounty/config.json': cfg(k), 'community/bounty/rounds/round-1-program.json': JSON.stringify(program), 'community/bounty/rounds/round-1-program.json.sig': JSON.stringify(signDoc(program, k.privateKey)), 'site/break-leeway/round-1.json': JSON.stringify({ program }) });
const src = (startKey, endKey) => memorySource([
  { rev: 'a'.repeat(40), at: '2026-12-10T00:00:00Z', files: { 'CHANGELOG.md': CL0, ...roundFiles(startKey) } },
  { rev: 'k'.repeat(40), at: '2026-12-15T10:00:00Z', subject: 'Round 1 files', author: 'someone', changed: ['community/bounty/config.json'], files: { 'CHANGELOG.md': CL0, ...roundFiles(endKey) } },
]);
const PIN = keyFingerprint(publicKeyB64(owner.publicKey));
check('Z-D3: the default pin is the real owner key of community/bounty/config.json', /^[0-9a-f]{64}$/.test(real));
const swapped = buildDigest({ source: src(owner, other), week: '2026-W51', now: NOW, ownerKeyPin: PIN });
check('Z-D3: a key swapped in config.json with re-signed files is not trusted ("not open yet")', swapped.breakLeeway.status === 'soon' && /not open yet/.test(swapped.breakLeeway.headline));
check('Z-D3: a loud warning when config.json changed the key during the week', swapped.warnings.some((w) => /^WARNING: .*changed during the week/.test(w)) && renderText(swapped).startsWith('!!! WARNING'));
const unpinned = buildDigest({ source: src(owner, owner), week: '2026-W51', now: NOW });
check('Z-D3: a key that is not the pinned one is refused with a warning (default pin)', unpinned.breakLeeway.status === 'soon' && unpinned.warnings.some((w) => /not the pinned key/.test(w)));
const ok = buildDigest({ source: src(owner, owner), week: '2026-W51', now: NOW, ownerKeyPin: PIN });
check('Z-D3: the pinned key verifies the signed program, no warning', ok.breakLeeway.status === 'open' && !ok.warnings.some((w) => /^WARNING/.test(w)));
const r = await main(['--week', '2026-W51', '--offline'], { env: { LEEWAY_OWNER_KEY_SHA256: 'nothex' }, source: src(owner, owner), now: NOW, out: () => {}, err: () => {} });
check('Z-D3: a malformed LEEWAY_OWNER_KEY_SHA256 is refused by the CLI', r === 1);
const outs = [];
const r2 = await main(['--week', '2026-W51', '--offline', '--json'], { env: { LEEWAY_OWNER_KEY_SHA256: PIN }, source: src(owner, owner), now: NOW, out: (s) => outs.push(s), err: () => {} });
check('Z-D3: LEEWAY_OWNER_KEY_SHA256 overrides the pin in the CLI', r2 === 0 && JSON.parse(outs.join('\n')).breakLeeway.status === 'open');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
