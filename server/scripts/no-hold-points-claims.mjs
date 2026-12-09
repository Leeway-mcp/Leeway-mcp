// "No points for holding" claims for check-site-claims.mjs (offline, no network).
//
// Owner rule: no holder payouts, no staking, no yield and no "hold to earn" of any kind. The activity season
// (community/quests) scores only verifiable actions: Telegram channel membership, the season survey and GitHub
// contributions. This check fails CI if
//   - any site page, site script, the quests README/bot texts or the season posts say points come from holding
//     $LEEWAY ("earn points for holding", "hold points", "holding gives points", "points from holding", ...);
//   - a published leaderboard file (site/leaderboard/**.json) has a "hold" point source or a "hold" breakdown;
//   - community/quests/config.json has points.hold or minHoldTokens (lib.mjs refuses those too).
// Negated sentences ("Holding $LEEWAY does not count", "earns no points") pass.
// checkNoHoldPoints() returns [name, ok, extra] rows so it can be tested without touching the real files.
//
// "No holder rewards" (owner decision, confirmed 2026-12-09): the token has no holder rewards, no staking, no payouts
// and no points for holding; it is used for access (Crew Pass), burns and bounty prizes. checkNoHolderRewards() fails if
//   - a site page (text, meta/social descriptions, alt texts and JSON-LD), site script, llms.txt, README.md,
//     docs/ROADMAP.md or docs/THREAT_MODEL.md claims holder rewards: "holder rewards", "rewards for holders",
//     "rewarded every epoch", "rewards epoch", "epoch payout", "hold to earn", "staking rewards/yield/APY",
//     "earn yield/APY/dividends", "holding $LEEWAY earns/pays out" ... (negated or "dropped" wording passes);
//   - any site file other than rewards.html links rewards.html, or the sitemap lists it;
//   - site/rewards.html is missing (old links must not 404), is not noindex, mentions an epoch, has a form or the old
//     rewards script, or does not say holder rewards were dropped and link token.html;
//   - epoch results are published under site/rewards/.
// Bounty and contest prize wording ("prizes", Break Leeway) is not a holder reward and is not matched.
import fs from 'node:fs';
import path from 'node:path';

const WINDOW = 80; // characters a "holding ... points" phrase may span
const NEGATION = /\b(?:no|not|never|nothing|none|neither|nor|without|isn't|doesn't|don't|cannot|can't|won't)\b|n't\b/i;

// Each pattern describes one way of saying "holding gets you points".
const PATTERNS = [
  /\bpoints?\s+(?:for|from|by|on)\s+(?:simply\s+|just\s+)?hold(?:ing)?\b/gi, //  "points for holding", "earn points by holding"
  /\bhold(?:ing)?\s+points?\b/gi, //                                               "hold points", "holding points"
  /\bhold(?:s|ing)?\b[^.!?<>\n]{0,WINDOW}?\b(?:earns?|earning|gives?|giving|scores?|scoring|counts?\s+(?:for|toward|towards)|adds?|awards?|gets?|wins?)\s+(?:you\s+)?(?:\w+\s+){0,2}points?\b/gi,
  /\bpoints?\b[^.!?<>\n]{0,WINDOW}?\b(?:come|comes|coming|based|computed|measured|calculated)\s+(?:only\s+)?(?:from|on)\s+(?:your\s+|how\s+(?:much|long)\s+(?:you\s+)?)?hold(?:ing|s)?\b/gi,
  /\bpoints?\s+(?:come|comes|coming)\s+(?:only\s+)?from\b[^.!?<>\n]{0,120}?\bhold(?:ing)?\b/gi, // "points come only from ...: holding $LEEWAY, ..."
  /\bpoints?\b[^.!?<>\n]{0,WINDOW}?\b(?:average|time-weighted|twab)\b[^.!?<>\n]{0,40}?\b(?:balance|hold(?:ing)?)\b/gi,
].map((re) => new RegExp(re.source.replace(/WINDOW/g, String(WINDOW)), re.flags));

/** Plain text of an HTML page: no tags, scripts or styles; entities that matter decoded. */
export function htmlText(html) {
  return String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<meta\b[^>]*\bcontent="([^"]*)"[^>]*>/gi, ' $1. ') // descriptions and social cards count
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#36;|&dollar;/g, '$').replace(/&rsquo;|&#39;/g, "'")
    .replace(/[ \t]+/g, ' ');
}

/** Every "points for holding" phrase in a text, except negated ones. Returns the offending snippets. */
export function holdPointClaims(text) {
  const t = String(text);
  const hits = [];
  for (const re of PATTERNS) {
    for (const m of t.matchAll(re)) {
      // the sentence part before the match counts too: "Holding $LEEWAY does not earn points"
      const start = Math.max(0, t.lastIndexOf('.', m.index) + 1, m.index - 40);
      const ctx = t.slice(start, m.index + m[0].length);
      if (NEGATION.test(ctx)) continue;
      hits.push(m[0].replace(/\s+/g, ' ').trim().slice(0, 120));
    }
  }
  return [...new Set(hits)];
}

/** "hold" as a point source or breakdown key anywhere in a leaderboard JSON document. */
export function leaderboardHoldKeys(doc) {
  const found = [];
  const walk = (v, where) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${where}[${i}]`)); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (/^(?:points|breakdown)$/.test(k) && x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).some((y) => /^hold/i.test(y))) found.push(`${where}.${k}`);
      if (/^minHold/i.test(k)) found.push(`${where}.${k}`);
      walk(x, `${where}.${k}`);
    }
  };
  walk(doc, '$');
  return [...new Set(found)];
}

const listFiles = (dir, keep) => {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, keep));
    else if (keep(p)) out.push(p);
  }
  return out;
};

/** Files the check reads, as { rel, kind: 'html'|'text'|'leaderboard'|'quests-config', body }. */
export function readNoHoldFiles(root) {
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const read = (p) => fs.readFileSync(p, 'utf8');
  const site = path.join(root, 'site');
  const files = [];
  for (const p of listFiles(site, (f) => /\.html$/.test(f))) files.push({ rel: rel(p), kind: 'html', body: read(p) });
  for (const p of listFiles(path.join(site, 'js'), (f) => /\.js$/.test(f))) files.push({ rel: rel(p), kind: 'text', body: read(p) });
  for (const p of listFiles(path.join(site, 'leaderboard'), (f) => /\.json$/.test(f))) files.push({ rel: rel(p), kind: 'leaderboard', body: read(p) });
  const q = path.join(root, 'community', 'quests');
  for (const f of ['README.md', 'bot-module.mjs', 'survey.json']) if (fs.existsSync(path.join(q, f))) files.push({ rel: `community/quests/${f}`, kind: 'text', body: read(path.join(q, f)) });
  if (fs.existsSync(path.join(q, 'config.json'))) files.push({ rel: 'community/quests/config.json', kind: 'quests-config', body: read(path.join(q, 'config.json')) });
  for (const p of listFiles(path.join(root, 'docs', 'twitter', 'copy'), (f) => /season|quest|leaderboard/i.test(path.basename(f)) && /\.md$/.test(f))) files.push({ rel: rel(p), kind: 'text', body: read(p) });
  return files;
}

export function checkNoHoldPoints(files) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const pages = files.filter((f) => f.kind === 'html' || f.kind === 'text');
  const bad = [];
  for (const f of pages) {
    const hits = holdPointClaims(f.kind === 'html' ? htmlText(f.body) : f.body);
    if (hits.length) bad.push(`${f.rel}: "${hits.join('", "')}"`);
  }
  add(`no page, script or season text says points come from holding $LEEWAY (${pages.length} files)`, pages.length > 0 && bad.length === 0, bad.join('; '));
  const lbs = files.filter((f) => f.kind === 'leaderboard');
  const badLb = [];
  for (const f of lbs) {
    let doc; try { doc = JSON.parse(f.body); } catch { badLb.push(`${f.rel}: not JSON`); continue; }
    const k = leaderboardHoldKeys(doc);
    if (k.length) badLb.push(`${f.rel}: ${k.slice(0, 4).join(', ')}${k.length > 4 ? ` (+${k.length - 4})` : ''}`);
  }
  add(`leaderboard files have no "hold" point source or breakdown (${lbs.length} files)`, badLb.length === 0, badLb.join('; '));
  const qc = files.find((f) => f.kind === 'quests-config');
  if (qc) {
    let cfg = null; try { cfg = JSON.parse(qc.body); } catch { /* reported below */ }
    const seasons = Array.isArray(cfg?.seasons) ? cfg.seasons : [];
    const offenders = seasons.filter((s) => (s.points && 'hold' in s.points) || 'minHoldTokens' in s).map((s) => s.id);
    add('community/quests/config.json: no season scores holding or requires a minimum hold', cfg && offenders.length === 0, cfg ? offenders.join(', ') : 'not JSON');
  }
  return rows;
}

/* ------------------------------------------------------------------------------------------------------------------
   No holder rewards
   ------------------------------------------------------------------------------------------------------------------ */

// Words before a match (same sentence) that make it a denial: "no holder rewards", "never holder rewards".
const HR_LEAD_NEGATION = /\b(?:no|not|never|nothing|none|neither|nor|without|isn't|aren't|doesn't|don't|won't|cannot|can't|dropped|removed|ended|discontinued|retired|cancell?ed|superseded|no\s+longer)\b|n't\b/i;
// Words right after a match that make it a denial: "Holder rewards were dropped". A plain "no" does not count here,
// so "Holder rewards every epoch, no staking needed" is still caught.
const HR_TRAIL_NEGATION = /^[^.!?<>\n]{0,40}?\b(?:(?:(?:was|were|are|is|have\s+been|has\s+been)\s+)?(?:dropped|removed|ended|discontinued|retired|cancell?ed|superseded)|(?:was|were|are|is)\s+not\s+(?:paid|planned|offered)|(?:do|does|will)\s+not\s+exist|no\s+longer)\b/i;

// Each pattern describes one way of saying "holding gets you paid".
export const HOLDER_REWARD_PATTERNS = [
  /\bholders?['’]?[\s_-]*rewards?\b/gi, //                                      "holder rewards", "holders' reward"
  /\brewards?\s+(?:for|to)\s+(?:token\s+|\$?leeway\s+)?holders?\b/gi, //          "rewards for holders"
  /\brewards?\s+(?:for|by|from)\s+(?:simply\s+|just\s+)?holding\b/gi, //          "rewards for holding"
  /\brewarded\s+(?:every|each|per)\s+(?:epoch|week|month|day)\b/gi, //            "rewarded every epoch"
  /\brewards?[\s_-]*epochs?\b/gi, //                                              "rewards epoch"
  /\bepochs?[\s_-]*(?:rewards?|payouts?|distributions?)\b/gi, //                  "epoch rewards", "epoch payout"
  /\b(?:rewards?|payouts?|distributions?)\s+(?:every|each|per)\s+epoch\b/gi, //   "payouts every epoch"
  /\bhold[\s-]+(?:to|and)[\s-]+earn\b/gi, //                                      "hold to earn", "hold-and-earn"
  /\bstaking\s+(?:rewards?|yields?|apy|apr|returns?)\b/gi, //                     "staking rewards", "staking yield"
  /\b(?:earn|earns|earning|get|gets|receive|receives)\s+(?:\w+\s+){0,2}(?:yield|apy|apr|dividends?)\b/gi, // "earn yield"
  /\bhold(?:ing|s)?\s+(?:the\s+token|\$?leeway)\b[^.!?<>\n]{0,60}?\b(?:rewarded|earns?\s+(?:you\s+)?(?:rewards?|tokens?|\$?leeway|yield)|pays?\s+(?:you|out))\b/gi,
];

/** Every holder-reward claim in a text, except denials. Returns the offending snippets. */
export function holderRewardClaims(text) {
  const t = String(text);
  const hits = [];
  for (const re of HOLDER_REWARD_PATTERNS) {
    for (const m of t.matchAll(re)) {
      const start = Math.max(0, t.lastIndexOf('.', m.index) + 1, m.index - 60);
      const lead = t.slice(start, m.index);
      const trail = t.slice(m.index + m[0].length, m.index + m[0].length + 80);
      if (HR_LEAD_NEGATION.test(lead) || HR_TRAIL_NEGATION.test(trail)) continue;
      hits.push(m[0].replace(/\s+/g, ' ').trim().slice(0, 120));
    }
  }
  return [...new Set(hits)];
}

/** Page text for the holder-reward check: visible text, meta contents, alt/title/aria-label values and JSON-LD. */
export function htmlClaimText(html) {
  const s = String(html);
  const ld = [...s.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const attrs = [...s.matchAll(/\b(?:alt|title|aria-label)="([^"]*)"/gi)].map((m) => m[1]);
  return [htmlText(s), ...attrs, ...ld].join('.\n');
}

const REWARDS_LINK = /(?:href|src)\s*=\s*["'](?:https?:\/\/leeway\.icu)?\/?rewards\.html[^"']*["']/i;
const REWARDS_JS = /['"`](?:https?:\/\/leeway\.icu)?\.?\/?rewards(?:\.html|\/)[^'"`]*['"`]/i;
const SITEMAP_REWARDS = /<loc>[^<]*\/rewards(?:\.html|\/)[^<]*<\/loc>/i;
const SKIP_SITE = [/^vendor\//, /\.min\.js$/, /^js\/onchain\.js$/, /^js\/verified-core\.js$/];

/**
 * Files the holder-reward check reads: site pages, scripts and llms.txt (rel to the repo root), README.md,
 * docs/ROADMAP.md, docs/THREAT_MODEL.md, the sitemap, site/rewards.html and anything under site/rewards/.
 */
export function readNoHolderRewardsFiles(root) {
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const site = path.join(root, 'site');
  const files = [];
  for (const p of listFiles(site, (f) => /\.(?:html|js|txt)$/.test(f))) {
    const r = rel(p);
    if (SKIP_SITE.some((re) => re.test(r.slice('site/'.length)))) continue;
    files.push({ rel: r, kind: /\.html$/.test(p) ? 'html' : 'text', body: fs.readFileSync(p, 'utf8') });
  }
  for (const f of ['README.md', 'docs/ROADMAP.md', 'docs/THREAT_MODEL.md']) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) files.push({ rel: f, kind: 'text', body: fs.readFileSync(p, 'utf8') });
  }
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  return {
    files,
    sitemap: read(path.join(site, 'sitemap.xml')),
    rewardsHtml: read(path.join(site, 'rewards.html')),
    rewardsDir: listFiles(path.join(site, 'rewards'), () => true).map(rel),
  };
}

export function checkNoHolderRewards({ files, sitemap, rewardsHtml, rewardsDir = [] }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);

  const bad = [];
  for (const f of files) {
    const hits = holderRewardClaims(f.kind === 'html' ? htmlClaimText(f.body) : f.body);
    if (hits.length) bad.push(`${f.rel}: "${hits.join('", "')}"`);
  }
  add(`no-holder-rewards: no page, script, llms.txt, README, roadmap or threat model claims holder rewards (${files.length} files)`, files.length > 0 && bad.length === 0, bad.join('; '));

  const linking = files.filter((f) => f.rel.startsWith('site/') && f.rel !== 'site/rewards.html')
    .map((f) => [f.rel, f.body.match(REWARDS_LINK)?.[0] || (/\.m?js$/.test(f.rel) ? f.body.match(REWARDS_JS)?.[0] : null)])
    .filter(([, m]) => m).map(([r, m]) => `${r}: ${m}`);
  add('no-holder-rewards: no site page or script links rewards.html', linking.length === 0, linking.slice(0, 6).join('; '));

  add('no-holder-rewards: the sitemap does not list rewards.html', sitemap != null && !SITEMAP_REWARDS.test(sitemap), sitemap == null ? 'site/sitemap.xml missing' : (sitemap.match(SITEMAP_REWARDS) || [''])[0]);
  add('no-holder-rewards: no epoch results published under site/rewards/', rewardsDir.length === 0, rewardsDir.slice(0, 5).join(', '));

  const h = rewardsHtml ?? '';
  const robots = h.match(/<meta\s+name=["']robots["']\s+content=["']([^"']*)["']/i)?.[1] || '';
  const t = htmlText(h).replace(/\s+/g, ' ');
  add('no-holder-rewards: site/rewards.html exists, so old links do not 404', rewardsHtml != null);
  add('no-holder-rewards: rewards.html is noindex', /\bnoindex\b/i.test(robots), robots || 'no robots meta');
  add('no-holder-rewards: rewards.html mentions no epoch, has no form and no rewards script', rewardsHtml != null && !/epoch/i.test(h) && !/<form\b/i.test(h) && !/js\/rewards\.js/i.test(h), (h.match(/.{0,40}(?:epoch|<form|js\/rewards\.js).{0,40}/i) || [''])[0]);
  add('no-holder-rewards: rewards.html says holder rewards were dropped and names Crew Pass, burns and bounty prizes',
    /holder rewards (?:were |was |have been )?dropped|dropped holder rewards/i.test(t) && /Crew Pass/.test(t) && /\bburn/i.test(t) && /\bbount/i.test(t), t.slice(0, 160));
  add('no-holder-rewards: rewards.html links token.html', /href=["']token\.html(?:#[^"']*)?["']/.test(h));
  return rows;
}
