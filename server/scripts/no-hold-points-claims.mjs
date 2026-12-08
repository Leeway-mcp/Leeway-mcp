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
