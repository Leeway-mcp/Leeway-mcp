// Site claims: no holder rewards (server/scripts/site-claims-rewards.mjs, run by check-site-claims.mjs).
// The committed site must pass; a page that links the old rewards page, says "holder rewards" or "rewards epoch",
// lists it in the sitemap, or turns rewards.html back into a rewards page must fail. Offline.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNoHolderRewards, readNoHolderRewardsFiles } from '../scripts/site-claims-rewards.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const allOk = (rows) => rows.length > 0 && rows.every(([, ok]) => ok);
const fails = (rows, re) => rows.some(([name, ok]) => !ok && re.test(name));
const bad = (rows) => rows.filter(([, ok]) => !ok).map(([n, , e]) => `${n} (${e})`).join('; ');

/* ---------- the committed site ---------- */
const real = readNoHolderRewardsFiles(root);
const rows = checkNoHolderRewards(real);
check('committed site passes every no-holder-rewards check', allOk(rows), bad(rows));
check('the scan covers the pages, scripts and sitemap', ['index.html', 'token.html', 'giveaway.html', 'js/giveaway.js', 'sitemap.xml'].every((f) => real.files.some(([p]) => p === f)));
check('rewards.html still exists, so old links keep working', real.rewardsHtml !== null);
check('the giveaway page exists and the contest rules URL points to it', fs.existsSync(path.join(root, 'site', 'giveaway.html'))
  && JSON.parse(fs.readFileSync(path.join(root, 'community', 'contest', 'config.json'), 'utf8')).rulesUrl === 'https://leeway.icu/giveaway.html#contest');
check('no page navigation lists a Rewards item', real.files.every(([f, s]) => !/\.html$/.test(f) || !/<a\b[^>]*>\s*Rewards\s*<\/a>/.test(s)));

/* ---------- variants ---------- */
const withFile = (f, mutate) => ({ ...real, files: real.files.map(([p, s]) => [p, p === f ? mutate(s) : s]) });
const idx = (mutate) => withFile('index.html', mutate);

check('a nav link to rewards.html fails', fails(checkNoHolderRewards(idx((s) => s.replace('<a href="token.html">Token</a>', '<a href="token.html">Token</a><a href="rewards.html">Rewards</a>'))), /links the old rewards page/));
check('an absolute link to /rewards.html fails', fails(checkNoHolderRewards(idx((s) => s + '<a href="https://leeway.icu/rewards.html#check">x</a>')), /links the old rewards page/));
check('a link to a rewards/ folder fails', fails(checkNoHolderRewards(idx((s) => s + '<a href="/rewards/latest.json">x</a>')), /links the old rewards page/));
check('a link to some holder-rewards page fails', fails(checkNoHolderRewards(idx((s) => s + '<a href="holder-rewards.html">x</a>')), /links the old rewards page|holder rewards/));
check('a script fetching rewards/ data fails', fails(checkNoHolderRewards(withFile('js/giveaway.js', (s) => s + "\nfetch('rewards/latest.json');")), /links the old rewards page/));
check('"holder rewards" in page copy fails', fails(checkNoHolderRewards(withFile('token.html', (s) => s.replace('</main>', '<p>Holder rewards are coming.</p></main>'))), /says "holder rewards"/));
check('"Holder-Rewards" in any spelling fails', fails(checkNoHolderRewards(idx((s) => s + '<!-- holder-rewards -->')), /says "holder rewards"/));
check('"holders\' rewards" fails', fails(checkNoHolderRewards(idx((s) => s + "<p>holders' rewards</p>")), /says "holder rewards"/));
check('"rewards epoch" fails', fails(checkNoHolderRewards(idx((s) => s + '<p>The next rewards epoch starts Monday.</p>')), /says "rewards epoch"/));
check('"epoch rewards" fails', fails(checkNoHolderRewards(idx((s) => s + '<p>Epoch rewards are paid weekly.</p>')), /says "epoch rewards"/));
check('the sitemap listing rewards.html fails', fails(checkNoHolderRewards({ ...real, sitemap: real.sitemap.replace('</urlset>', '<url><loc>https://leeway.icu/rewards.html</loc></url></urlset>') }), /sitemap/));
check('published epoch files under site/rewards/ fail', fails(checkNoHolderRewards({ ...real, rewardsDir: ['latest.json', 'epoch-1.json'] }), /site\/rewards\//));
check('rewards.html without noindex fails', fails(checkNoHolderRewards({ ...real, rewardsHtml: real.rewardsHtml.replace(/<meta name="robots"[^>]*>/, '') }), /noindex/));
check('rewards.html with an epoch card fails', fails(checkNoHolderRewards({ ...real, rewardsHtml: real.rewardsHtml.replace('</main>', '<div id="epochBody"></div></main>') }), /mentions no epoch/));
check('rewards.html with a wallet checker fails', fails(checkNoHolderRewards({ ...real, rewardsHtml: real.rewardsHtml.replace('</main>', '<form id="checkForm"></form><script src="js/rewards.js"></script></main>') }), /wallet checker/));
check('rewards.html without the Crew Pass pointer fails', fails(checkNoHolderRewards({ ...real, rewardsHtml: real.rewardsHtml.replaceAll('Crew Pass', 'something') }), /Crew Pass/));
check('rewards.html without the giveaway pointer fails', fails(checkNoHolderRewards({ ...real, rewardsHtml: real.rewardsHtml.replaceAll('giveaway.html', 'index.html') }), /giveaway/));
check('rewards.html may link itself (canonical) without failing', allOk(checkNoHolderRewards({ ...real, files: real.files.map(([p, s]) => [p, p === 'rewards.html' ? s + '<a href="rewards.html">self</a>' : s]) })));
check('correct wording ("no rewards for holding", "No staking") passes', allOk(checkNoHolderRewards(idx((s) => s + '<p>No rewards for holding. No staking.</p>'))));
check('a missing rewards.html (404) still passes the link checks', allOk(checkNoHolderRewards({ ...real, rewardsHtml: null, files: real.files.filter(([p]) => p !== 'rewards.html') })));

console.log(failed ? `\n${failed} check(s) failed` : '\nall no-holder-rewards site checks passed');
process.exitCode = failed ? 1 : 0;
