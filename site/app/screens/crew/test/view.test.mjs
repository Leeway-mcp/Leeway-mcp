// Crew Pass screen: node tests of the view models (no DOM, no network). The Free vs Crew rows are compared with the
// table in docs/design/crew-pass.md section 3, and the dev fixtures with community/crew/config.json, so neither can
// drift from the source of truth. Run: node site/app/screens/crew/test/view.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  alertKind, allowanceModel, chainChoices, clockParts, fmtAgo, fmtLeft, fmtUtc, heroModel, isAddress, pausedLabel,
  perkRows, passFirst, profileStatus, progressModel, safeLink, subOf, subOrder, SUBS, watchLeadModel,
} from '../view.js';
import { meta } from '../index.js';
import { CONFIG, PERKS, meFor, watchesFor } from './fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
let failed = 0; let passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const NOW = Date.parse('2026-12-24T12:00:00Z');
const H = 3600_000;

/* formatting */
check('fmtLeft: hours and minutes, days past 48 h, under a minute, null for bad input', fmtLeft(41 * H + 12 * 60_000) === '41 h 12 min' && fmtLeft(5 * 60_000) === '5 min' && fmtLeft(72 * H) === '3 d 0 h' && fmtLeft(30_000) === 'under a minute' && fmtLeft(-1) === null && fmtLeft(NaN) === null);
check('clockParts: h:mm:ss without wrapping hours', JSON.stringify(clockParts(41 * H + 5 * 60_000 + 7_000)) === JSON.stringify({ h: '41', m: '05', s: '07' }) && clockParts(-5).h === '0');
check('fmtAgo', fmtAgo(NOW - 10_000, NOW) === 'just now' && fmtAgo(NOW - 26 * 60_000, NOW) === '26 min ago' && fmtAgo(NOW - 5 * H, NOW) === '5 h ago' && fmtAgo(NOW - 72 * H, NOW) === '3 d ago');
check('fmtUtc: UTC, as the bot shows it', fmtUtc(Date.parse('2026-12-24T14:05:00Z')) === '24 Dec 2026, 14:05 UTC');

/* hero for every pass state */
const tone = (s) => heroModel(meFor(s, NOW), NOW);
check('hero active: crew, full ring, no clock', tone('active').tone === 'crew' && tone('active').title === 'You\'re crew.' && tone('active').ring === 1 && tone('active').clockTo === null);
const pend = tone('pending');
check('hero pending: counting down to activeAt, ring = share of the 72 h window already held', pend.tone === 'count' && pend.clockTo === meFor('pending', NOW).pass.activeAt && pend.ring > 0.4 && pend.ring < 0.45 && pend.cta === 'link');
check('hero pending below the threshold: no clock, ring 0', tone('below').tone === 'none' && tone('below').clockTo === null && tone('below').ring === 0);
const gr = tone('grace');
check('hero grace: clock to graceEnds, ring = share of the 48 h grace left', gr.tone === 'grace' && gr.clockTo === meFor('grace', NOW).pass.graceEnds && Math.abs(gr.ring - 29.08 / 48) < 0.01);
check('hero paused: perks off, watches paused not deleted, link CTA', tone('paused').tone === 'paused' && /paused, not deleted/.test(tone('paused').line) && tone('paused').cta === 'link');
check('hero granted pass: crew with an end date', tone('granted').tone === 'crew' && /Crew perks are on until/.test(tone('granted').line) && tone('granted').clockLabel === 'Granted pass ends in');
check('hero none / preview / closed', tone('none').title === 'Join the crew' && tone('preview').tone === 'preview' && tone('preview').cta === null && tone('closed').tone === 'closed');
check('hero lines take the threshold and window from the API answer', tone('pending').line.includes(`${CONFIG.threshold} $LEEWAY`) && tone('pending').line.includes(`${CONFIG.windowHours} hours`));

/* non-holders: Wallet Watch first, the pass second */
const lead = (s) => watchLeadModel(meFor(s, NOW));
check('watch lead: shown to non-holders (no wallet, linked below the threshold, not open yet)', !!lead('none') && !!lead('below') && !!lead('closed'));
check('watch lead: not for crew, grace, paused, a countdown, a granted pass, or the preview', ['active', 'grace', 'paused', 'pending', 'granted', 'preview'].every((s) => lead(s) === null));
check('watch lead: free tier from the API, no token, no threshold in it', lead('none').free === `Free: ${PERKS.free.wallets === 1 ? '1 wallet' : `${PERKS.free.wallets} wallets`} on ${PERKS.free.chains === 1 ? '1 chain' : `${PERKS.free.chains} chains`}. No token needed.` && !/\$LEEWAY|\bhold/i.test(JSON.stringify(lead('none'))));

/* progress */
const pm = progressModel(meFor('grace', NOW));
check('progress: window minimum first, then now, with percents from the API', pm.rows[0].key === 'min' && pm.rows[0].pct === 79.7 && pm.rows[1].pct === 80.4 && pm.rows[0].label === 'Lowest over 72 h');
check('progress: none without balances', progressModel(meFor('none', NOW)) === null);

/* Free vs Crew = the design doc table, row for row */
const doc = fs.readFileSync(path.join(repo, 'docs', 'design', 'crew-pass.md'), 'utf8');
const sec = doc.split('## 3. Free vs Crew')[1].split('\n## ')[0];
const rows = sec.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| |')).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
const norm = (s) => s.replace(/\*\*|`/g, '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
const cellMd = (c) => `${c.yes ? '✅' : ''}${c.yes && c.text ? ' ' : ''}${c.text}`;
const mine = perkRows(PERKS);
check('perks: 5 rows, as many as the design doc', rows.length === 5 && mine.length === 5, `doc ${rows.length}`);
mine.forEach((r, i) => {
  const d = rows[i] || [];
  check(`perks row ${i + 1}: title matches the design doc`, norm(`${r.title}${r.note ? ` ${r.note}` : ''}`) === norm(d[0] || ''), `${norm(`${r.title} ${r.note || ''}`)} vs ${norm(d[0] || '')}`);
  check(`perks row ${i + 1}: Free and Crew cells match the design doc`, cellMd(r.free) === d[1] && cellMd(r.crew) === d[2], `${cellMd(r.free)} | ${cellMd(r.crew)} vs ${d[1]} | ${d[2]}`);
});

/* fixtures mirror the crew service config (dev page only, but never invented) */
const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'community', 'crew', 'config.json'), 'utf8'));
const profilesSrc = fs.readFileSync(path.join(repo, 'community', 'crew', 'lib', 'profiles.mjs'), 'utf8');
const perMember = Number(/perMember:\s*(\d+)/.exec(profilesSrc)?.[1]);
check('fixtures = community/crew/config.json (threshold, window, grace, tiers, chains, bot) and the profile limit', CONFIG.threshold === Number(cfg.thresholdTokens).toLocaleString('en-US') && CONFIG.windowHours === cfg.windowHours && CONFIG.graceHours === cfg.graceHours && PERKS.free.wallets === cfg.freeTier.wallets && PERKS.free.chains === cfg.freeTier.chains && PERKS.crew.wallets === cfg.crewTier.wallets && PERKS.chains.map((c) => c.key).join() === cfg.launchChains.join() && CONFIG.bot === cfg.botUsername && PERKS.profiles === perMember);

/* watch */
const amFree = allowanceModel(watchesFor('pending', NOW));
check('allowance: free tier 1 of 1, full', amFree.tier === 'free' && amFree.used === 1 && amFree.max === 1 && amFree.full === true);
const amCrew = allowanceModel(watchesFor('active', NOW));
check('allowance: crew counts distinct wallets (one wallet on two chains = 1)', amCrew.tier === 'crew' && amCrew.used === 2 && amCrew.max === 10 && !amCrew.full);
check('allowance: no wallet linked -> needsWallet', allowanceModel(watchesFor('none', NOW)).needsWallet === true);
check('chain choices: "All chains" only when the allowance covers every launch chain', chainChoices(watchesFor('active', NOW))[0].key === 'all' && !chainChoices(watchesFor('pending', NOW)).some((c) => c.key === 'all') && chainChoices(watchesFor('pending', NOW)).length === 2);
check('paused labels; unknown and prototype keys fall back', pausedLabel(null) === 'Watching' && /allowance/.test(pausedLabel('tier')) && pausedLabel('constructor') === 'Paused' && pausedLabel('__proto__') === 'Paused');
check('alert kinds; unknown kinds shown as words, prototype keys not looked up', alertKind('approval').label === 'New approval' && alertKind('poisoning').tone === 'bad' && alertKind('new_kind').label === 'new kind' && alertKind('constructor').label === 'constructor');
check('isAddress', isAddress(' 0x8aC4e5Bd1c0f7aE2bB6a1E0cC3d4F5a6B7c891fE ') && !isAddress('0x123') && !isAddress('8aC4e5Bd1c0f7aE2bB6a1E0cC3d4F5a6B7c891fEaa'));
check('profile status: live, update in review, expired, in review', profileStatus({ status: 'published' }, NOW).label === 'Live' && profileStatus({ status: 'published', updatePending: true }, NOW).label.includes('update') && profileStatus({ status: 'published', expiresAt: NOW - 1 }, NOW).label === 'Expired' && profileStatus({ status: 'pending' }, NOW).label === 'In review');

/* links and routes */
check('safeLink: https on known hosts only', safeLink('https://basescan.org/tx/0x1') === 'https://basescan.org/tx/0x1' && safeLink('https://leeway.icu/agent/x') && safeLink('https://t.me/LeewayProBot')
  && safeLink('javascript:alert(1)') === null && safeLink('http://leeway.icu/') === null && safeLink('https://evil.example/') === null && safeLink('https://user:pw@leeway.icu/') === null && safeLink('https://leeway.icu.evil.example/') === null && safeLink(null) === null);
check('sub-pages: only the four; unknown and prototype names go to the default (Wallet Watch before crew/me)', SUBS.join() === 'pass,watch,alerts,profiles' && subOf('watch') === 'watch' && subOf('pass') === 'pass' && subOf('constructor') === 'watch' && subOf('__proto__') === 'watch' && subOf(undefined) === 'watch');
{
  // review 18ba F5: someone without the token opens on Wallet Watch, with Crew Pass last; token users keep the pass first
  const none = { open: true, pass: { state: 'none' }, wallets: [] };
  const linked = { open: true, pass: { state: 'none' }, wallets: [{ wallet: '0x1' }] };
  const pending = { open: true, pass: { state: 'pending' }, wallets: [] };
  const granted = { open: true, pass: { state: 'none', granted: { until: 1 } }, wallets: [] };
  check('default segment: no token -> watch; a pass in any state, a grant or a linked wallet -> pass', subOf(undefined, none) === 'watch' && subOf(undefined, { preview: true }) === 'watch' && subOf(undefined, null) === 'watch'
    && ['active', 'grace', 'paused', 'pending'].every((x) => subOf(undefined, { pass: { state: x } }) === 'pass') && subOf(undefined, linked) === 'pass' && subOf(undefined, granted) === 'pass' && passFirst(pending) && !passFirst(none));
  check('segment order: no token -> watch, alerts, profiles, pass; token users -> pass first', subOrder(none).join() === 'watch,alerts,profiles,pass' && subOrder(linked).join() === 'pass,watch,alerts,profiles' && subOrder(null).join() === 'watch,alerts,profiles,pass');
  check('an explicit segment wins for everyone', subOf('pass', none) === 'pass' && subOf('alerts', linked) === 'alerts');
}
check('screen meta per CONTRACT.md', meta.id === 'crew' && meta.title === 'Crew Pass' && typeof meta.order === 'number' && meta.needs.includes('auth') && Object.isFrozen(meta));

/* copy: what a reader can see in the screen's files */
const files = ['index.js', 'view.js', 'dom.js', 'test/dev.html', 'test/dev.js'].map((f) => fs.readFileSync(path.join(here, '..', f), 'utf8'));
const strings = files.map((s) => (s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1').match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || []).join('\n')).join('\n');
const { BANNED } = await import(path.join(repo, 'server', 'scripts', 'crew-claims.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));
const reader = strings.replace(/safe[-_]?area|SafeArea|safeArea|safeLink/g, 'inset');
check('copy: no financial-return wording (crew-claims BANNED list)', !BANNED.test(reader), String(BANNED.exec(reader)));
check('copy: no "partner", no overclaim words, no market talk', !/\bpartners?\b/i.test(reader) && !/\b(audited|independent|safe|rug-proof|unhackable|anonymous)\b/i.test(reader) && !/\b(price[sd]?|pump(?:s|ed|ing)?|moon(?:ing)?|ROI|profit\w*|100x|buy now)\b/i.test(reader));
check('copy: the open-source tools never need the token, the pass is access to hosted tools', /never need the token/.test(reader) && /No staking, no lockups/.test(reader));
check('no innerHTML / insertAdjacentHTML / eval in the screen', !files.some((s) => /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(s)));
check('shipped files: no API newer than iOS 15 web views, no host in a URL', !files.slice(0, 3).some((s) => /\.at\(|Object\.hasOwn|findLast|structuredClone/.test(s)) && !files.slice(0, 3).some((s) => /https?:\/\/(?!leeway\.icu|t\.me)/.test(s)));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
