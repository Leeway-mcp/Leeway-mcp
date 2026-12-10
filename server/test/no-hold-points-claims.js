// "No points for holding" claims (offline): the committed site, season texts and leaderboard files pass; the wording
// that was live on leaderboard.html before the fix, and other ways of saying it, are caught; negated wording passes.
// Same for "no holder rewards": the committed tree passes, the wording that was live on rewards.html, token.html and
// index.html is caught, denials and bounty prize wording pass, and the rewards.html notice / sitemap / link rules hold.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkNoHoldPoints, holdPointClaims, htmlText, leaderboardHoldKeys, readNoHoldFiles,
  checkNoHolderRewards, holderRewardClaims, htmlClaimText, readNoHolderRewardsFiles,
} from '../scripts/no-hold-points-claims.mjs';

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

// ---------------------------------------------------------------------------------------------------------------
// No holder rewards
// ---------------------------------------------------------------------------------------------------------------

// 6. the committed tree passes
const hr = readNoHolderRewardsFiles(root);
const hrRows = checkNoHolderRewards(hr);
const hrBad = hrRows.filter(([, ok]) => !ok);
check(`holder rewards: committed site, llms.txt, README, roadmap and threat model pass (${hr.files.length} files, ${hrRows.length} rows)`, hr.files.length >= 30 && hrRows.length === 9 && hrBad.length === 0, hrBad.map(([n, , e]) => `${n}: ${e}`).join('; '));
check('holder rewards: the token, home, rewards and leaderboard pages, llms.txt and the roadmap are among the files checked',
  ['site/token.html', 'site/index.html', 'site/rewards.html', 'site/leaderboard.html', 'site/llms.txt', 'README.md', 'docs/ROADMAP.md', 'docs/THREAT_MODEL.md'].every((r) => hr.files.some((f) => f.rel === r)));

// 7. what was live before the fix (all of it is caught)
const OLD_HR = [
  '<title>$LEEWAY Holder Rewards &amp; Giveaway | Leeway</title>',
  '<meta name="description" content="Hold $LEEWAY on Robinhood Chain and get rewarded every epoch. Rewards follow how much you held and for how long." />',
  '<p class="label reveal">[ Holder rewards ]</p>',
  '<script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":2,"name":"Holder rewards","item":"https://leeway.icu/rewards.html"}]}</script>',
  '<a href="rewards.html" class="btn btn--ghost">Holder rewards <i>→</i></a>',
  '<p>Holder rewards are discretionary distributions from the team\'s allocation, not yield; they are being replaced by activity-based seasons.</p>',
];
for (const h of OLD_HR) check(`caught: old "${h.replace(/<[^>]+>/g, '').slice(0, 50)}…"`, holderRewardClaims(htmlClaimText(h)).length > 0, holderRewardClaims(htmlClaimText(h)).join(' | '));

// 8. other ways of saying it
const HR_FALSE = [
  'Hold $LEEWAY and get rewarded every epoch.',
  'Rewards for holders are paid weekly.',
  'Earn rewards for holding $LEEWAY.',
  'Past reward epochs with manifest hashes.',
  'The next epoch payout goes out on Friday.',
  'Hold to earn: the longer you hold, the more you get.',
  'Staking rewards up to 12% APY.',
  'Holders earn yield from protocol fees.',
  'Holding $LEEWAY pays you a share every week.',
  'Holder rewards every epoch, no staking needed.',
];
for (const t of HR_FALSE) check(`caught: "${t}"`, holderRewardClaims(t).length > 0);

// 9. denials and legitimate prize wording pass
const HR_TRUE = [
  '$LEEWAY has no holder rewards, no staking, no payouts and no points for holding.',
  'Holder rewards were dropped.',
  'Holder rewards dropped | Leeway',
  'MCP and Guard stay free and never require it; no revenue share, no staking, no holder rewards.',
  'Pays $LEEWAY contest, season and bounty prizes (there are no holder rewards).',
  'Break Leeway pays for security research that was done and reported. It is not yield, interest or a return on holding anything.',
  'After the window ends the top 3 by points receive prizes in $LEEWAY.',
  'Bounties are discretionary payments for specific work. They are not an investment return, interest or yield.',
  'Holding $LEEWAY pays nothing out: no holder rewards, no staking.',
  'Dividend and split awareness for tokenized stocks.',
];
for (const t of HR_TRUE) check(`passes: "${t.slice(0, 70)}"`, holderRewardClaims(t).length === 0, holderRewardClaims(t).join(' | '));

// 10. structure: links, sitemap, the notice page, published epochs
const NOTICE = '<html><head><title>Holder rewards dropped | Leeway</title><meta name="robots" content="noindex, follow" /></head><body><h1>Holder rewards<br />were dropped</h1><p>Leeway Crew Pass access, burns and bounty prizes. <a href="token.html">Token</a></p></body></html>';
const good = { files: [{ rel: 'site/index.html', kind: 'html', body: '<a href="token.html">Token</a>' }], sitemap: '<urlset><url><loc>https://leeway.icu/token.html</loc></url></urlset>', rewardsHtml: NOTICE, rewardsDir: [] };
const rowOk = (input, name) => checkNoHolderRewards(input).find(([n]) => n.includes(name))[1];
check('structure: a clean tree passes every row', checkNoHolderRewards(good).every(([, ok]) => ok), checkNoHolderRewards(good).filter(([, ok]) => !ok).map(([n]) => n).join('; '));
check('structure: a nav link to rewards.html fails', !rowOk({ ...good, files: [{ rel: 'site/token.html', kind: 'html', body: '<a href="rewards.html">Rewards</a>' }] }, 'links rewards.html'));
check('structure: a script fetching rewards/latest.json fails', !rowOk({ ...good, files: [{ rel: 'site/js/x.js', kind: 'text', body: "fetch('rewards/latest.json')" }] }, 'links rewards.html'));
check('structure: the sitemap listing rewards.html fails', !rowOk({ ...good, sitemap: '<loc>https://leeway.icu/rewards.html</loc>' }, 'sitemap'));
check('structure: a missing rewards.html fails (old links would 404)', !rowOk({ ...good, rewardsHtml: null }, 'exists'));
check('structure: rewards.html without noindex fails', !rowOk({ ...good, rewardsHtml: NOTICE.replace(/<meta name="robots"[^>]*>/, '') }, 'noindex'));
check('structure: rewards.html with an epoch or a form fails', !rowOk({ ...good, rewardsHtml: NOTICE.replace('</body>', '<h2>Current epoch</h2></body>') }, 'mentions no epoch') && !rowOk({ ...good, rewardsHtml: NOTICE.replace('</body>', '<form></form></body>') }, 'mentions no epoch'));
check('structure: rewards.html that does not say rewards were dropped, or does not link token.html, fails', !rowOk({ ...good, rewardsHtml: NOTICE.replace(/(?:were )?dropped/g, 'are live') }, 'were dropped') && !rowOk({ ...good, rewardsHtml: NOTICE.replace('href="token.html"', 'href="index.html"') }, 'links token.html'));
check('structure: epoch files under site/rewards/ fail', !rowOk({ ...good, rewardsDir: ['site/rewards/epoch-1.json'] }, 'epoch results'));

console.log(failed ? `\n${failed} check(s) failed` : '\nall no-hold-points checks passed');
process.exit(failed ? 1 : 0);
