// No holder rewards on the site (owner decision, 5 December 2026), offline checks used by check-site-claims.mjs:
//   - no published site file says "holder rewards" or "rewards epoch" (or "epoch rewards"), in any spelling;
//   - no page links the old rewards page (rewards.html, /rewards/, holder-rewards) except that page itself;
//   - the sitemap does not list it;
//   - site/rewards.html, kept so old links still work, is a short noindex notice: no epochs, no wallet checker,
//     no rewards script, and it points to Crew Pass and to the giveaway page;
//   - no epoch results are published under site/rewards/.
// checkNoHolderRewards() is pure and returns [name, ok, extra] rows; readNoHolderRewardsFiles() reads the real tree.
import fs from 'node:fs';
import path from 'node:path';

// Phrases the site must never use again.
export const BANNED = [
  { name: 'holder rewards', re: /holders?['’]?[\s_-]*rewards?/i },
  { name: 'rewards epoch', re: /rewards?[\s_-]*epochs?/i },
  { name: 'epoch rewards', re: /epochs?[\s_-]*rewards?/i },
];
// A link (href, src, sitemap loc) to the old rewards page, a rewards/ folder or a holder-rewards page.
const REWARDS_LINK = /(?:href|src)\s*=\s*["'](?:https?:\/\/leeway\.icu)?\/?(?:rewards(?:\.html|\/)|[^"']*holder[\w-]*rewards?)[^"']*["']/i;
// In scripts: a string naming the old page or a rewards/ data folder, e.g. fetch('rewards/latest.json').
const REWARDS_JS = /['"`](?:https?:\/\/leeway\.icu)?\.?\/?rewards(?:\.html|\/)[^'"`]*['"`]/i;
const SITEMAP_LINK = /<loc>[^<]*(?:\/rewards(?:\.html|\/)|holder[\w-]*rewards?)[^<]*<\/loc>/i;
const TEXT_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.json', '.xml', '.txt', '.css', '.svg', '.md', '.webmanifest']);
// Generated or third-party code, not site copy.
const SKIP = [/^vendor\//, /\.min\.js$/, /^js\/onchain\.js$/, /^js\/verified-core\.js$/, /^assets\/three\./];

const text = (html) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/**
 * @param {{ files: Array<[string, string]>, sitemap: string, rewardsHtml: string|null, rewardsDir: string[] }} input
 *   files: [path relative to site/, content] for every published text file
 */
export function checkNoHolderRewards({ files, sitemap, rewardsHtml, rewardsDir }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);

  for (const b of BANNED) {
    const hits = files.filter(([, s]) => b.re.test(s)).map(([f, s]) => `${f}: "${s.match(b.re)[0]}"`);
    add(`no-holder-rewards: the site never says "${b.name}"`, hits.length === 0, hits.slice(0, 5).join('; '));
  }

  const linkIn = (f, s) => (REWARDS_LINK.test(s) ? s.match(REWARDS_LINK)[0] : /\.m?js$/.test(f) && REWARDS_JS.test(s) ? s.match(REWARDS_JS)[0] : null);
  const linking = files.filter(([f, s]) => f !== 'rewards.html' && /\.(html?|m?js|json|xml|txt)$/.test(f) && linkIn(f, s))
    .map(([f, s]) => `${f}: ${linkIn(f, s)}`);
  add('no-holder-rewards: no page links the old rewards page', linking.length === 0, linking.slice(0, 5).join('; '));

  add('no-holder-rewards: sitemap does not list the old rewards page', !SITEMAP_LINK.test(sitemap), (sitemap.match(SITEMAP_LINK) || [''])[0]);

  add('no-holder-rewards: no epoch results published under site/rewards/', rewardsDir.length === 0, rewardsDir.slice(0, 5).join(', '));

  if (rewardsHtml != null) {
    const robots = rewardsHtml.match(/<meta\s+name=["']robots["']\s+content=["']([^"']*)["']/i)?.[1] || '';
    add('no-holder-rewards: rewards.html is noindex', /\bnoindex\b/i.test(robots), robots || 'no robots meta');
    const t = text(rewardsHtml);
    add('no-holder-rewards: rewards.html mentions no epoch', !/epoch/i.test(rewardsHtml), (rewardsHtml.match(/.{0,40}epoch.{0,40}/i) || [''])[0]);
    add('no-holder-rewards: rewards.html has no wallet checker or rewards script', !/<form\b/i.test(rewardsHtml) && !/js\/rewards\.js/i.test(rewardsHtml));
    add('no-holder-rewards: rewards.html says rewards for holding are not paid', /no rewards for holding/i.test(t) && /not planned/i.test(t), t.slice(0, 120));
    add('no-holder-rewards: rewards.html points to Crew Pass', /Crew Pass/.test(t) && /href="index\.html#(?:crew-pass|roadmap)"|href="crew\.html"/.test(rewardsHtml));
    add('no-holder-rewards: rewards.html points to the giveaway page', /href="giveaway\.html/.test(rewardsHtml));
  }
  return rows;
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

export function readNoHolderRewardsFiles(root) {
  const site = path.join(root, 'site');
  const files = walk(site)
    .filter((f) => TEXT_EXT.has(path.extname(f).toLowerCase()) && !SKIP.some((re) => re.test(f)))
    .map((f) => [f, fs.readFileSync(path.join(site, f), 'utf8')]);
  const rewardsPath = path.join(site, 'rewards.html');
  const dir = path.join(site, 'rewards');
  return {
    files,
    sitemap: fs.readFileSync(path.join(site, 'sitemap.xml'), 'utf8'),
    rewardsHtml: fs.existsSync(rewardsPath) ? fs.readFileSync(rewardsPath, 'utf8') : null,
    rewardsDir: fs.existsSync(dir) ? walk(dir) : [],
  };
}
