// "No points for holding" claims (offline): the committed site, season texts and leaderboard files pass; the wording
// that was live on leaderboard.html before the fix, and other ways of saying it, are caught; negated wording passes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNoHoldPoints, holdPointClaims, htmlText, leaderboardHoldKeys, readNoHoldFiles } from '../scripts/no-hold-points-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 1. the committed files pass
const files = readNoHoldFiles(root);
const rows = checkNoHoldPoints(files);
const bad = rows.filter(([, ok]) => !ok);
check(`committed site, season texts, leaderboard files and quests config pass (${files.length} files)`, files.length >= 20 && rows.length === 3 && bad.length === 0, bad.map(([n, , e]) => `${n}: ${e}`).join('; '));
check('the leaderboard page and its script are among the files checked', files.some((f) => f.rel === 'site/leaderboard.html') && files.some((f) => f.rel === 'site/js/leaderboard.js') && files.some((f) => f.rel === 'community/quests/config.json'));

// 2. what leaderboard.html said before the fix (all of it is caught)
const OLD_HTML = [
  '<meta name="description" content="The Leeway activity season: earn points for holding $LEEWAY over time, joining the Telegram channel, answering the community survey and contributing on GitHub. Top ranks win $LEEWAY. Open-source, verifiable results." />',
  '<meta property="og:description" content="Earn points for holding $LEEWAY, community membership, the survey and GitHub contributions. Top ranks win $LEEWAY. Verifiable, open-source results." />',
  '<p class="lb-hero__lead reveal">Points come only from things anyone can check: holding $LEEWAY over time, joining the Telegram channel, answering the community survey and contributing on GitHub. The top ranks win $LEEWAY.</p>',
];
for (const h of OLD_HTML) check(`caught: old leaderboard.html "${h.replace(/<[^>]+>|content="|"\s*\/>/g, '').slice(0, 50)}…"`, holdPointClaims(htmlText(h)).length > 0, holdPointClaims(htmlText(h)).join(' | '));
const OLD_PAGE = `<html><head>${OLD_HTML[0]}</head><body>${OLD_HTML[2]}</body></html>`;
const r = checkNoHoldPoints([{ rel: 'site/leaderboard.html', kind: 'html', body: OLD_PAGE }]);
check('checkNoHoldPoints fails a page with the old wording and names the file', !r[0][1] && /site\/leaderboard\.html/.test(r[0][2]));

// 3. other ways of saying it (bot texts, posts)
const FALSE = [
  'Hold points come from its average $LEEWAY balance over season s1.',
  'Earn points by holding $LEEWAY.',
  'Holding $LEEWAY earns you points every week.',
  'Holding longer gives more points.',
  'Your points are based on how long you hold.',
  'Points are computed from your time-weighted average $LEEWAY balance.',
  'Get points for simply holding the token.',
  'Each wallet that holds 10,000 $LEEWAY scores 100 points.',
];
for (const t of FALSE) check(`caught: "${t}"`, holdPointClaims(t).length > 0);

// 4. honest and negated wording passes
const TRUE = [
  'Points come only from things you do that anyone can check: contributing on GitHub, joining the Telegram channel and answering the community survey. Holding $LEEWAY does not count. The top ranks win $LEEWAY.',
  'Your $LEEWAY balance is never read for points, so buying or holding the token changes nothing here.',
  'Holding $LEEWAY earns no points.',
  'Wallets shown hold that rank right now. Ranks are final when the season closes.',
  'Prizes for season s1 go to this wallet. Its balance does not count for points. See /points.',
  'Hunters earn points for verified findings against Leeway. It is not a holder reward and there is nothing to hold to earn.',
  'Crew Pass: hold $LEEWAY to unlock hosted features. Holding gives access, never points or payouts.',
];
for (const t of TRUE) check(`passes: "${t.slice(0, 70)}…"`, holdPointClaims(t).length === 0, holdPointClaims(t).join(' | '));

// 5. data files
check('leaderboard JSON: a "hold" point source or breakdown is caught',
  leaderboardHoldKeys({ points: { hold: 'sqrt of average balance', telegram: 50 }, leaderboard: [{ breakdown: { hold: 10, telegram: 50 } }] }).length === 2
  && leaderboardHoldKeys({ points: { telegram: 50, survey: 100, github: { star: 25 } }, leaderboard: [{ breakdown: { telegram: 50, survey: 0, github: 25 } }] }).length === 0);
const cfgRows = (season) => checkNoHoldPoints([{ rel: 'x.html', kind: 'html', body: '<p>ok</p>' }, { rel: 'community/quests/config.json', kind: 'quests-config', body: JSON.stringify({ seasons: [season] }) }]);
check('quests config: points.hold or minHoldTokens fails, the action-only season passes',
  !cfgRows({ id: 's1', points: { hold: { curve: 'sqrt' }, telegram: 50 } })[2][1] && !cfgRows({ id: 's1', minHoldTokens: '0', points: { telegram: 50 } })[2][1]
  && cfgRows({ id: 's1', minGithubPoints: 25, points: { telegram: 50, survey: 100, github: {} } })[2][1]);
const lbRows = checkNoHoldPoints([{ rel: 'x.html', kind: 'html', body: '<p>ok</p>' }, { rel: 'site/leaderboard/latest.json', kind: 'leaderboard', body: JSON.stringify({ points: { hold: 'x' } }) }]);
check('checkNoHoldPoints fails a leaderboard file with a hold source', !lbRows[1][1] && /latest\.json/.test(lbRows[1][2]));

console.log(failed ? `\n${failed} check(s) failed` : '\nall no-hold-points checks passed');
process.exit(failed ? 1 : 0);
