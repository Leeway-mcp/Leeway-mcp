// Leeway Week: the weekly digest (docs/twitter/STRATEGY.md, "Leeway Week"). Builds an X thread, a Telegram post and a
// claims table for one ISO week from the repository and public data only:
//   shipped       CHANGELOG headings of the week (Server and Leeway Guard), release notes, git log of the week by area
//   burned        site/token/burns.json (written by community/burns/snapshot.mjs), figures through burnSummary()
//   Break Leeway  owner-signed files in community/bounty/rounds/ (verified), cross-checked with site/break-leeway/
//   metrics       site/metrics/latest.json (GitHub stars, npm weekly downloads); null stays unknown
//   next          the open "Now" headings of docs/ROADMAP.md, in order
// Every line of the posts has a row in the claims table that points to a file at a commit, a commit, or a tx.
// Nothing is posted anywhere. No dependencies beyond the community package (viem, through community/bounty/lib.mjs).
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { burnSummary } from '../burns/snapshot.mjs';
import { escapeHtml, REPO_BLOB, SITE, PACKAGE } from '../announce/lib.mjs';
import { isoWeek } from '../metrics/snapshot.mjs';
import { EXPLORER } from '../metrics/snapshot.mjs';
import {
  KIND, KIND_BOARD, KIND_PROGRAM, checkProgram, checkScoreboard, manifestOf, parsePublic, publicKeyB64, roundStatus, verifyRoundSignature,
} from '../bounty/lib.mjs';

export const DAY = 86_400_000;
export const SERIES_START = '2026-W50'; // Leeway Week #1 (STRATEGY.md: Dec 13–14)
export const X_LIMIT = 280;
export const X_LINK = 23; // X counts every link as 23 characters
export const TG_MESSAGE = 4096;
export const TG_CAPTION = 1024;
export const REPO = 'https://github.com/Leeway-mcp/Leeway-mcp';
export const PATHS = Object.freeze({
  changelog: 'CHANGELOG.md', roadmap: 'docs/ROADMAP.md', burns: 'site/token/burns.json', metrics: 'site/metrics/latest.json',
  bountyConfig: 'community/bounty/config.json', rounds: 'community/bounty/rounds', siteRound: (id) => `site/break-leeway/${id}.json`,
  notes: (v) => `docs/releases/v${v}.md`,
});
/**
 * SHA-256 of the Break Leeway owner public key (DER SPKI) the digest trusts (Z-D3). The key in
 * community/bounty/config.json must match it, so a change to config.json and the round files in the same commits cannot
 * vouch for itself. Override with buildDigest({ ownerKeyPin }) or env LEEWAY_OWNER_KEY_SHA256 (a workflow variable).
 */
export const OWNER_KEY_SHA256 = '0681e387467b2e7789e1ba7bc1d255d9d716b0770e3dc58a921dd7672d096128';
export const keyFingerprint = (b64) => crypto.createHash('sha256').update(Buffer.from(String(b64), 'base64')).digest('hex');
export const AREAS = Object.freeze(['server', 'guard', 'site', 'community', 'docs']);
export const AREA_LABEL = Object.freeze({ server: 'Server', guard: 'Guard', site: 'Site', community: 'Community', docs: 'Docs' });

/* ---------- weeks ---------- */

/** "2026-W50" → { week, start, end (ms, UTC, end exclusive) }. Throws on anything else. */
export function parseWeek(s) {
  const m = /^(\d{4})-W(\d{2})$/.exec(String(s));
  if (!m) throw new Error(`not an ISO week (YYYY-Www): ${s}`);
  const y = Number(m[1]), w = Number(m[2]);
  const jan4 = Date.UTC(y, 0, 4);
  const mon1 = jan4 - ((new Date(jan4).getUTCDay() || 7) - 1) * DAY;
  const start = mon1 + (w - 1) * 7 * DAY;
  if (w < 1 || isoWeek(new Date(start)) !== s) throw new Error(`no such ISO week: ${s}`);
  return { week: s, start, end: start + 7 * DAY };
}
export const currentWeek = (now = Date.now()) => isoWeek(new Date(now));
/** Series number: 2026-W50 is #1. Null before the series started. */
export function seriesNumber(week) {
  const n = Math.round((parseWeek(week).start - parseWeek(SERIES_START).start) / (7 * DAY)) + 1;
  return n >= 1 ? n : null;
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Dec 7–13, 2026", "Nov 30 – Dec 6, 2026", "Dec 28, 2026 – Jan 3, 2027" (Monday to Sunday, UTC). */
export function weekDates(week) {
  const { start } = parseWeek(week);
  const a = new Date(start), b = new Date(start + 6 * DAY);
  const [ma, da, ya] = [MON[a.getUTCMonth()], a.getUTCDate(), a.getUTCFullYear()];
  const [mb, db, yb] = [MON[b.getUTCMonth()], b.getUTCDate(), b.getUTCFullYear()];
  if (ya !== yb) return `${ma} ${da}, ${ya} – ${mb} ${db}, ${yb}`;
  if (ma !== mb) return `${ma} ${da} – ${mb} ${db}, ${yb}`;
  return `${ma} ${da}–${db}, ${yb}`;
}
const iso = (ms) => new Date(ms).toISOString();
const shortDay = (t) => { const d = new Date(t); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const commas = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/* ---------- lengths and wording ---------- */

const W1 = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const URL_RE = /\bhttps?:\/\/[^\s]+|\b(?:[a-z0-9-]+\.)+(?:icu|com|org|io|dev|app|net|xyz)(?:\/[^\s]*)?/gi;
/**
 * Length as X counts it (twitter-text v3 weights): every link is 23, code points in the Latin and general punctuation
 * ranges count 1, everything else (CJK, emoji, arrows, "…") counts 2. Text is NFC-normalized first.
 */
export function xLength(text) {
  let n = 0;
  const rest = String(text).normalize('NFC').replace(URL_RE, (u) => {
    const trail = /[.,;:!?)\]]+$/.exec(u);
    n += X_LINK + (trail ? trail[0].length : 0);
    return '';
  });
  for (const ch of rest) { const cp = ch.codePointAt(0); n += W1.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2; }
  return n;
}
export const tgLength = (s) => String(s).length; // Telegram counts UTF-16 units; raw HTML (tags included) is an upper bound

/** Words the strategy never uses (STRATEGY.md "Rules", pillar 5). */
export const FORBIDDEN = /\b(prices?|priced|pricing|yields?|earn(s|ed|ing)?|APY|APR|moon|staking|stake|holder rewards?|profits?|audited|independent(ly)?|prizes?)\b|\$\s?\d/i;
/** Words a commit subject may not carry into a post: claims about third parties and token promotions (Z-D1). */
export const HIGHLIGHT_REFUSE = /\b(partner(s|ed|ing|ships?)?|official(ly)?|airdrops?|giveaways?|endorse\w*|backed|sponsor\w*|claim (at|your|now|here))\b/i;
/**
 * Why a commit subject may not become a highlight, or null. Subjects are written by whoever made the commit, so only
 * plain ASCII text without links survives: NFKC first (fullwidth and compatibility forms fold to ASCII), then no
 * non-ASCII letters, digits, marks or invisible characters (homoglyphs such as Cyrillic "А"), no URL, host, dotted
 * name (X and Telegram link bare domains, and ".md" or ".sh" are domains too), e-mail or @mention, then the wording
 * rules and the third-party claim words.
 */
export function highlightProblem(subject) {
  const t = String(subject).normalize('NFKC');
  if (/[\p{L}\p{N}\p{M}\p{Cf}\p{Co}\p{Cn}]/u.test(t.replace(/[\x00-\x7F]/g, ''))) return 'non-ASCII letters or invisible characters';
  if (/[\x00-\x1F\x7F]/.test(t)) return 'control characters';
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(t) || /\bwww\./i.test(t)) return 'a URL';
  if (/[A-Za-z0-9-]\.[A-Za-z][A-Za-z0-9-]*/.test(t)) return 'a host or dotted name';
  if (/(^|[^A-Za-z0-9_])@[A-Za-z0-9_]/.test(t) || /[A-Za-z0-9]@[A-Za-z0-9]/.test(t)) return 'an @mention or e-mail';
  const w = wordingProblem(t);
  if (w) return w;
  const m = HIGHLIGHT_REFUSE.exec(t);
  return m ? `third-party claim wording "${m[0]}"` : null;
}
export function wordingProblem(text) {
  const m = FORBIDDEN.exec(String(text));
  return m ? `forbidden wording "${m[0]}"` : null;
}
export function assertWording(text, where) {
  const p = wordingProblem(text);
  if (p) throw new Error(`${where}: ${p}`);
}

/* ---------- sources: the repository at a revision ---------- */

/**
 * The repository through git (read-only). ref: the branch to read (HEAD by default; main in the workflow).
 *   revBefore(ms)         last first-parent commit of ref with a committer date before ms (null if none)
 *   read(rev, path)       file content at rev, or null
 *   commits(since, until) non-merge commits that landed on ref in [since, until): reachable from revBefore(until) and
 *                         not from revBefore(since), so a branch merged in the week counts with its own commits
 *                         { sha, date, author, subject, files }
 *   introducedBy(text, since, until, path)  first commit of that range whose diff adds `text` to path
 */
export function gitSource({ root, ref = 'HEAD' }) {
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (sha) => ({ sha, short: sha.slice(0, 7), url: `${REPO}/commit/${sha}` });
  return {
    kind: 'git',
    revBefore(ms) { const s = git(['rev-list', '-1', '--first-parent', `--before=${iso(ms)}`, ref]).trim(); return s || null; },
    read(rev, p) { if (!rev) return null; try { return git(['show', `${rev}:${p}`]); } catch { return null; } },
    commits(since, until) {
      const range = this.range(since, until);
      if (!range) return [];
      const out = git(['log', ...range, '--no-merges', '--name-only', '--format=%x1e%H%x1f%cI%x1f%an%x1f%s']);
      const fp = new Set(git(['rev-list', '--first-parent', ...range]).split('\n').map((x) => x.trim()).filter(Boolean));
      return out.split('\x1e').filter((b) => b.trim()).map((b) => {
        const [head, ...files] = b.split('\n');
        const [sha, date, author, subject] = head.split('\x1f');
        return { ...commit(sha), date, author, subject, firstParent: fp.has(sha), files: files.map((f) => f.trim()).filter(Boolean) };
      });
    },
    range(since, until) {
      const a = this.revBefore(since), b = this.revBefore(until);
      if (!b || a === b) return null;
      return a ? [`${a}..${b}`] : [b];
    },
    introducedBy(text, since, until, p) {
      const range = this.range(since, until);
      if (!range) return null;
      const out = git(['log', ...range, '--reverse', '--format=%H %cI', '-S', text, '--', p]).trim().split('\n').filter(Boolean);
      if (!out.length) return null;
      const [sha, date] = out[0].split(' ');
      return { ...commit(sha), date };
    },
  };
}

/**
 * An in-memory repository for tests and dry runs: snapshots [{ rev, at (ISO), files: { path: content }, subject?,
 * author?, changed?, merged? }] oldest first. Each snapshot is one commit; merged: true marks a commit that came in
 * through a merge (not on the first-parent line of main).
 */
export function memorySource(snapshots) {
  const snaps = [...snapshots].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const commit = (s) => ({ sha: s.rev, short: String(s.rev).slice(0, 7), url: `${REPO}/commit/${s.rev}` });
  const inRange = (s, since, until) => { const t = Date.parse(s.at); return t >= since && t < until; };
  return {
    kind: 'memory',
    revBefore(ms) { const s = snaps.filter((x) => Date.parse(x.at) < ms).pop(); return s ? s.rev : null; },
    read(rev, p) { const s = snaps.find((x) => x.rev === rev); return s && Object.prototype.hasOwnProperty.call(s.files, p) ? s.files[p] : null; },
    commits(since, until) {
      return snaps.filter((s) => inRange(s, since, until) && s.subject).map((s) => ({ ...commit(s), date: s.at, author: s.author || 'Leeway', subject: s.subject, firstParent: s.merged !== true, files: s.changed || Object.keys(s.files) }));
    },
    introducedBy(text, since, until, p) {
      let prev = null;
      for (const s of snaps) {
        const has = String(s.files[p] ?? '').includes(text);
        if (has && !(prev && String(prev.files[p] ?? '').includes(text)) && inRange(s, since, until)) return { ...commit(s), date: s.at };
        prev = s;
      }
      return null;
    },
  };
}

/* ---------- shipped: CHANGELOG ---------- */

const cleanMd = (s) => String(s).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
const STATUS_RE = /\b(built|store|stores|upload|uploaded|pending|draft|rolling out)\b/i;

/** Version headings of the Server and Leeway Guard sections: [{ product, line, version, title, date, status }]. */
export function changelogHeadings(md) {
  const out = [];
  let product = null;
  for (const line of String(md ?? '').split(/\r?\n/)) {
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) { product = /^server\b/i.test(h2[1]) ? 'server' : /^leeway guard\b/i.test(h2[1]) ? 'guard' : null; continue; }
    const h3 = /^###\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)(.*)$/.exec(line);
    if (!product || !h3) continue;
    let rest = h3[2].trim().replace(/^[·:\-–—]\s*/, '');
    let date = null, status = null;
    const dm = /\s*\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(rest);
    if (dm) { date = dm[1]; rest = rest.slice(0, dm.index).trim(); }
    const sm = /\s*\(([^()]+)\)\s*$/.exec(rest);
    if (sm && STATUS_RE.test(sm[1])) { status = cleanMd(sm[1]); rest = rest.slice(0, sm.index).trim(); }
    out.push({ product, line, version: h3[1], title: cleanMd(rest.replace(/^[·:\-–—]\s*/, '')), date, status });
  }
  return out;
}

/**
 * Releases of the week: headings dated inside the week, and undated headings that are new in the week (absent from the
 * CHANGELOG at the week's start), dated by the commit that added them. npm: { mode: 'ok', latest } | { mode: 'offline' }
 * | { mode: 'unknown' }; "on npm" is set only when npm's latest dist-tag is that exact version.
 */
export function releasesOfWeek({ source, w, startRev, endRev, npm }) {
  const now = changelogHeadings(source.read(endRev, PATHS.changelog));
  const before = new Set(changelogHeadings(source.read(startRev, PATHS.changelog)).map((h) => h.line));
  const out = [];
  for (const h of now) {
    let when = null, by = null;
    if (h.date) { const t = Date.parse(`${h.date}T00:00:00Z`); if (t >= w.start && t < w.end) when = h.date; }
    else if (!before.has(h.line)) {
      by = source.introducedBy(h.line, w.start, w.end, PATHS.changelog);
      // a heading written on a branch before the week lands with the merge: it counts for this week
      if (by) { const t = Date.parse(by.date); when = (t >= w.start && t < w.end ? new Date(t) : new Date(w.start)).toISOString().slice(0, 10); }
    }
    if (!when) continue;
    const notes = h.product === 'server' && source.read(endRev, PATHS.notes(h.version)) !== null ? PATHS.notes(h.version) : null;
    const onNpm = h.product === 'server' && npm?.mode === 'ok' && npm.latest === h.version;
    out.push({ ...h, when, introducedBy: by, notes, notesUrl: notes ? `${REPO_BLOB}/${notes}` : null, onNpm });
  }
  return out;
}

/** "Leeway 1.0.1: Idempotency, … (preview), on npm" / "Leeway Guard 0.4.0: built, not in the stores yet". */
const statusText = (st, n) => (st ? (/built|not uploaded/i.test(st) ? 'built, not in the stores yet' : cut(st, n)) : null);
export function releaseLine(r, { short = false } = {}) {
  const name = r.product === 'guard' ? `Leeway Guard ${r.version}` : `Leeway ${r.version}`;
  const status = statusText(r.status, short ? 40 : 90);
  if (!short) r = { ...r, title: cut(r.title || '', 90) };
  const tail = [status, r.onNpm ? 'on npm' : null].filter(Boolean).join(', ');
  if (short) return `${name}${tail ? ` (${tail})` : ''}`;
  return `${name}${r.title ? `: ${r.title}` : ''}${tail ? `${r.title ? ', ' : ': '}${tail}` : ''}`;
}
const semverCmp = (x, y) => { const p = (v) => v.split(/[.-]/).map((n) => (/^\d+$/.test(n) ? Number(n) : n)); const [a, b] = [p(x), p(y)]; for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
/**
 * One phrase per product for short spaces (X, the card): "Leeway 1.0.1 (on npm)", "Leeway 1.0.0, 1.0.1 (1.0.1 on npm)",
 * "Leeway 0.6.0 → 1.0.1 (10 releases; 1.0.1 on npm)", "Leeway Guard 0.4.0 (built, not in the stores yet)".
 */
export function releaseSummary(releases) {
  const out = [];
  for (const product of ['server', 'guard']) {
    const rs = releases.filter((r) => r.product === product).sort((x, y) => semverCmp(x.version, y.version));
    if (!rs.length) continue;
    if (rs.length === 1) { out.push(releaseLine(rs[0], { short: true })); continue; }
    const name = product === 'guard' ? 'Leeway Guard' : 'Leeway';
    const top = rs[rs.length - 1];
    const status = statusText(top.status, 40);
    const notes = [status && `${top.version} ${status}`, ...rs.filter((r) => r.onNpm).map((r) => `${r.version} on npm`)].filter(Boolean);
    const versions = rs.length > 3 ? `${rs[0].version} → ${top.version}` : rs.map((r) => r.version).join(', ');
    const parts = [rs.length > 3 ? `${rs.length} releases` : null, notes.join(', ') || null].filter(Boolean);
    out.push(`${name} ${versions}${parts.length ? ` (${parts.join('; ')})` : ''}`);
  }
  return out;
}

/* ---------- shipped: git log by area ---------- */

export function areaOf(file) {
  const f = String(file).replace(/\\/g, '/');
  if (/^(server|claude-plugin|integrations|examples)\//.test(f)) return 'server';
  if (/^(extension|store)\//.test(f)) return 'guard';
  if (/^(site|deploy)\//.test(f)) return 'site';
  if (/^community\//.test(f)) return 'community';
  if (/^CHANGELOG\.md$/i.test(f)) return null; // touched by most commits: says nothing about the area
  if (/^docs\//.test(f) || /^[^/]+\.md$/i.test(f)) return 'docs';
  return null;
}
/** The area most of a commit's files belong to (ties: AREAS order). Null when none of its files is in an area. */
export function commitArea(files) {
  const n = {};
  for (const f of files) { const a = areaOf(f); if (a) n[a] = (n[a] || 0) + 1; }
  let best = null;
  for (const a of AREAS) if (n[a] && (!best || n[a] > n[best])) best = a;
  return best;
}
/** Bot commits and chores never become highlights. */
export const CHORE = /^(merge\b|weekly public metrics|burn ledger|copy \d+\b|revert\b|wip\b)|refreshed from chain|\b\d{4}-\d{2}-\d{2} refresh\b|\b(version bump|typo|chore|prep)\b|^release \S+: date\b/i;
const SECURITY = /\b(security|vulnerab\w*|cve-\d+|ghsa-|harden\w*|refuse[sd]?|redact\w*|sanitiz\w*|injection|spoof\w*|allowlist|escap\w+|trusted|never split)\b/i;
const FIX = /\b(fix(es|ed)?|bug|no longer|regression|crash\w*|repair\w*)\b/i;
const FEATURE = /\b(add(s|ed)?|new|introduc\w*|ship(s|ped)?|launch\w*|support\w*|releas\w*|publish\w*|feat|kit|page)\b|^feat/i;
export function classify(subject) {
  if (SECURITY.test(subject)) return 'security';
  if (FIX.test(subject)) return 'fix';
  if (FEATURE.test(subject)) return 'feature';
  return null;
}
const KIND_RANK = { security: 3, feature: 2, fix: 1 };
const tidy = (s) => {
  const t = String(s).replace(/^(feat|fix|docs|chore|ci|test|refactor|build|perf)(\([^)]*\))?!?:\s*/, '').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
/** Cut at a word boundary with an ellipsis; never splits a surrogate pair. */
export function cut(s, n) {
  s = String(s);
  if (s.length <= n) return s;
  let c = s.slice(0, n - 1);
  const last = c.charCodeAt(c.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) c = c.slice(0, -1);
  const sp = c.lastIndexOf(' ');
  return (sp > n * 0.5 ? c.slice(0, sp) : c).replace(/[\s,;:.(·–—-]+$/, '') + '…';
}

/** Shortens at a natural break (": ", ", ", " (", "; ") when one falls between 20 and n characters, else cut(). */
export function shorten(s, n) {
  s = String(s);
  if (s.length <= n) return s;
  let best = -1;
  for (const sep of [': ', '; ', ', ', ' (', ' — ']) {
    let i = s.indexOf(sep);
    while (i >= 0) { if (i >= 20 && i <= n && i > best) best = i; i = s.indexOf(sep, i + 1); }
  }
  return best > 0 ? s.slice(0, best).replace(/[\s,;:.(·–—-]+$/, '') : cut(s, n);
}

/**
 * Commits of the week grouped by area, plus at most `max` highlights picked by message rules: security, then features,
 * then fixes; round-robin over areas so one area cannot take every slot; first-parent commits with safe subjects only.
 */
export function gitOfWeek({ source, w, max = 6 }) {
  const all = source.commits(w.start, w.end);
  const real = all.filter((c) => !/\[bot\]$/i.test(c.author) && !CHORE.test(c.subject));
  const byArea = Object.fromEntries(AREAS.map((a) => [a, 0]));
  const cands = [];
  for (const c of real) {
    const area = commitArea(c.files);
    if (!area) continue;
    byArea[area]++;
    const kind = classify(c.subject);
    const text = tidy(tidy(c.subject).replace(new RegExp(`^${AREA_LABEL[area]}:\\s*`, 'i'), '')); // no "Docs: Docs: …"
    // highlights only from commits made on main itself (first parent), never from merged contributor commits, and
    // only subjects that pass highlightProblem() (Z-D1)
    if (kind && c.firstParent !== false && !highlightProblem(c.subject) && !highlightProblem(text)) cands.push({ ...c, area, kind, text: text.normalize('NFKC') });
  }
  const pools = AREAS.map((a) => cands.filter((c) => c.area === a).sort((x, y) => KIND_RANK[y.kind] - KIND_RANK[x.kind] || Date.parse(y.date) - Date.parse(x.date)));
  const picked = [];
  for (let round = 0; picked.length < max && pools.some((p) => p.length > round); round++) {
    const layer = pools.map((p) => p[round]).filter(Boolean).sort((x, y) => KIND_RANK[y.kind] - KIND_RANK[x.kind]);
    for (const c of layer) if (picked.length < max) picked.push(c);
  }
  picked.sort((x, y) => AREAS.indexOf(x.area) - AREAS.indexOf(y.area) || Date.parse(x.date) - Date.parse(y.date));
  return { total: all.length, counted: real.length, byArea, highlights: picked.map(({ sha, short, url, date, area, kind, text, subject }) => ({ sha, short, url, date, area, kind, text, subject })) };
}

/* ---------- burns ---------- */

/**
 * Burns of the week and the running total at the week's end, from a burns.json document (site/token/burns.json).
 * Chain history never changes, so the newest snapshot is read. Figures go through burnSummary (whole tokens rounded
 * down, percent half-up to 0.01%, count). Null when there is no snapshot.
 */
export function burnsOfWeek(doc, w) {
  if (!doc) return null;
  const all = Array.isArray(doc.burns) ? doc.burns : [];
  for (const b of all) if (!/^\d{1,78}$/.test(String(b.amount)) || Number.isNaN(Date.parse(b.time)) || !/^0x[0-9a-fA-F]{64}$/.test(String(b.tx))) throw new Error('unexpected burns data (a burn row)');
  const listed = all.reduce((s, b) => s + BigInt(b.amount), 0n);
  const warnings = [];
  if (String(listed) !== String(doc.burned) || all.length !== doc.count) warnings.push('burns.json: the listed burns do not add up to its burned/count totals');
  const sum = (rows) => rows.reduce((s, b) => s + BigInt(b.amount), 0n).toString();
  const week = all.filter((b) => { const t = Date.parse(b.time); return t >= w.start && t < w.end; });
  const upto = all.filter((b) => Date.parse(b.time) < w.end);
  const snapshotAt = typeof doc.updatedAt === 'string' ? doc.updatedAt : null;
  const covered = snapshotAt ? Date.parse(snapshotAt) >= w.end : false;
  return {
    week: { ...burnSummary({ burned: sum(week), totalSupply: doc.totalSupply, count: week.length }), txs: week.map((b) => ({ tx: b.tx, time: b.time, url: `${EXPLORER}/tx/${b.tx}` })) },
    total: burnSummary({ burned: sum(upto), totalSupply: doc.totalSupply, count: upto.length }),
    snapshotAt, covered, warnings,
  };
}

/* ---------- Break Leeway ---------- */

function readSignedAt(source, rev, file, { kind, id, pub }) {
  const raw = source.read(rev, file);
  if (raw === null) return { doc: null, why: 'absent' };
  let doc, sig;
  try { doc = JSON.parse(raw); } catch { return { doc: null, why: `${file} is not JSON` }; }
  try { sig = JSON.parse(source.read(rev, `${file}.sig`) ?? 'null'); } catch { sig = null; }
  if (!pub) return { doc: null, why: 'owner public key not pinned' };
  if (doc?.kind !== kind || doc?.id !== id) return { doc: null, why: `${file} is not the ${kind} of ${id}` };
  if (manifestOf(doc) !== doc.manifest) return { doc: null, why: `${file}: manifest does not match content` };
  const v = verifyRoundSignature(doc, sig, pub);
  if (!v.ok) return { doc: null, why: `${file}: ${v.why}` };
  return { doc, sig, why: '' };
}

/**
 * Round status and leaderboard changes from the owner-signed files only. A file that is unsigned, signed by another key
 * or broken counts as absent (with a warning). The site's published copy must carry the same manifests.
 */
export function breakLeewayOfWeek({ source, w, startRev, endRev, now, id = 'round-1', ownerKeyPin = OWNER_KEY_SHA256 }) {
  const warnings = [];
  const keyAt = (rev) => { try { const k = parsePublic(JSON.parse(source.read(rev, PATHS.bountyConfig) ?? '{}').ownerPublicKey); return k ? publicKeyB64(k) : null; } catch { return null; } };
  let pub = keyAt(endRev);
  const before = startRev ? keyAt(startRev) : null;
  if (startRev && before !== pub) warnings.push(`WARNING: the Break Leeway owner key in ${PATHS.bountyConfig} changed during the week (${before ? keyFingerprint(before).slice(0, 16) : 'none'}... -> ${pub ? keyFingerprint(pub).slice(0, 16) : 'none'}...): check who changed it before posting`);
  if (pub && keyFingerprint(pub) !== String(ownerKeyPin).toLowerCase()) {
    warnings.push(`WARNING: the owner key in ${PATHS.bountyConfig} (sha256 ${keyFingerprint(pub).slice(0, 16)}...) is not the pinned key (${String(ownerKeyPin).slice(0, 16)}...): Break Leeway files are treated as unsigned`);
    pub = null;
  }
  const files = { program: `${PATHS.rounds}/${id}-program.json`, board: `${PATHS.rounds}/${id}-scoreboard.json`, winners: `${PATHS.rounds}/${id}.json` };
  const get = (rev, f, kind) => { const r = readSignedAt(source, rev, f, { kind, id, pub }); if (r.why && r.why !== 'absent' && rev === endRev) warnings.push(r.why); return r.doc; };
  let program = get(endRev, files.program, KIND_PROGRAM);
  if (program && checkProgram(program).length) { warnings.push(`${files.program}: ${checkProgram(program).join('; ')}`); program = null; }
  const validBoard = (b) => (b && program && !checkScoreboard(b, program).length ? b : null);
  const board = validBoard(get(endRev, files.board, KIND_BOARD));
  const prevBoard = validBoard(get(startRev, files.board, KIND_BOARD));
  const winners = program ? get(endRev, files.winners, KIND) : null;
  const site = (() => { try { return JSON.parse(source.read(endRev, PATHS.siteRound(id)) ?? 'null'); } catch { return null; } })();
  if (program && (!site || site.program?.manifest !== program.manifest)) warnings.push(`${PATHS.siteRound(id)} does not carry the signed program ${program.manifest.slice(0, 12)}…`);
  if (board && site?.scoreboard?.manifest !== board.manifest) warnings.push(`${PATHS.siteRound(id)} does not carry the signed scoreboard ${board.manifest.slice(0, 12)}…`);
  const at = Math.min(now, w.end - 1000);
  const st = program ? roundStatus({ program, scoreboard: board, winners, now: at }) : { key: 'soon', label: 'not open yet' };
  const name = `Round ${id.slice('round-'.length)}`;
  const top = (board?.rows || []).slice(0, 3).map((r) => ({ rank: r.rank, handle: r.handle.replace(/^@/, ''), points: r.points }));
  const changes = [];
  if (board) {
    const before = new Map((prevBoard?.rows || []).map((r) => [r.handle.toLowerCase(), r.rank]));
    for (const r of board.rows.slice(0, 10)) {
      const was = before.get(r.handle.toLowerCase());
      if (was === undefined) changes.push({ handle: r.handle.replace(/^@/, ''), from: null, to: r.rank });
      else if (was !== r.rank) changes.push({ handle: r.handle.replace(/^@/, ''), from: was, to: r.rank });
    }
  }
  let headline, detail;
  const end = program ? Date.parse(program.end) : null, start = program ? Date.parse(program.start) : null;
  if (st.key === 'soon') { headline = 'Break Leeway: not open yet.'; detail = 'No scores yet.'; }
  else if (st.key === 'upcoming') { headline = `Break Leeway ${name} opens ${shortDay(start)}, ${hhmm(start)} UTC and runs to ${shortDay(end)} (owner-signed program).`; detail = 'No scores yet.'; }
  else if (st.key === 'open') { headline = `Break Leeway ${name} is open until ${shortDay(end)}, ${hhmm(end)} UTC.`; detail = board ? null : 'No scores yet.'; }
  else if (st.key === 'none') { headline = `Break Leeway ${name} closed with no valid findings.`; detail = null; }
  else if (st.key === 'closed') { headline = `Break Leeway ${name} closed ${shortDay(end)}; triage is under way.`; detail = board ? null : 'No scores yet.'; }
  else { headline = `Break Leeway ${name}: winners signed.`; detail = null; }
  if (board && !detail) detail = top.length ? `Top: ${top.map((r) => `#${r.rank} ${r.handle} (${r.points} pts)`).join(', ')}.` : 'No scores yet.';
  const changeLine = changes.length ? changes.slice(0, 4).map((c) => (c.from === null ? `${c.handle} new at #${c.to}` : `${c.handle} #${c.from} → #${c.to}`)).join(', ') : null;
  return { id, status: st.key, label: st.label, headline, detail, changeLine, top, changes, program: program ? { manifest: program.manifest, start: program.start, end: program.end } : null, board: board ? { manifest: board.manifest, seq: board.seq, updatedAt: board.updatedAt } : null, files, warnings };
}

/* ---------- metrics ---------- */

const METRIC_IDS = [['github.stars', 'GitHub stars'], ['npm.weeklyDownloads', 'npm downloads, last 7 days']];
/** GitHub stars and npm weekly downloads from site/metrics/latest.json. A null value stays unknown (and is not posted). */
export function metricsOfWeek(raw) {
  let doc = null;
  try { doc = raw ? JSON.parse(raw) : null; } catch { doc = null; }
  if (!doc || !Array.isArray(doc.metrics)) return { week: null, items: METRIC_IDS.map(([id, label]) => ({ id, label, value: null, known: false })) };
  return {
    week: typeof doc.week === 'string' ? doc.week : null,
    items: METRIC_IDS.map(([id, label]) => {
      const m = doc.metrics.find((x) => x && x.id === id);
      const ok = m && Number.isFinite(m.value) && m.value >= 0;
      return { id, label, value: ok ? m.value : null, known: !!ok, api: m?.api || null, fetchedAt: m?.fetchedAt || null };
    }),
  };
}

/* ---------- next ---------- */

/** The open headings (not marked ✅) of the "## Now" section of docs/ROADMAP.md, in order, without status and emoji. */
export function roadmapNow(md) {
  const lines = String(md ?? '').split(/\r?\n/);
  const out = [];
  let inNow = false;
  for (const l of lines) {
    const h2 = /^##\s+(.+)$/.exec(l);
    if (h2) { inNow = /^now\b/i.test(h2[1].trim()); continue; }
    const h3 = /^###\s+(.+)$/.exec(l);
    if (!inNow || !h3 || h3[1].includes('✅')) continue;
    let t = cleanMd(h3[1]).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim();
    const colon = t.indexOf(': ');
    if (colon > 0) t = t.slice(0, colon);
    out.push({ title: t.trim(), heading: h3[1].trim() });
  }
  return out;
}

/* ---------- the digest ---------- */

/**
 * Builds the digest. opts: { source, week, now, npm ({ mode, latest, checkedAt }), caption (bool: Telegram image
 * caption, 1024), burnsDoc (override: a live readBurns() result), round }.
 */
export function buildDigest({ source, week, now = Date.now(), npm = { mode: 'offline' }, caption = false, burnsDoc, round = 'round-1', ownerKeyPin = OWNER_KEY_SHA256 }) {
  const w = parseWeek(week);
  const startRev = source.revBefore(w.start);
  const endRev = source.revBefore(Math.min(w.end, now + 1000));
  if (!endRev) throw new Error(`no commit before the end of ${week}`);
  const headRev = source.revBefore(now + 1000) || endRev;
  const warnings = [];
  if (npm.mode === 'unknown') warnings.push('npm registry not reachable: "on npm" claims omitted');

  const seen = { ...w, end: Math.min(w.end, now + 1000) }; // only what has happened by `now`
  const releases = releasesOfWeek({ source, w: seen, startRev, endRev, npm });
  const git = gitOfWeek({ source, w: seen });
  let bdoc = burnsDoc ?? null;
  if (!bdoc) { const raw = source.read(headRev, PATHS.burns); try { bdoc = raw ? JSON.parse(raw) : null; } catch { bdoc = null; warnings.push(`${PATHS.burns} is not JSON`); } }
  let burns = null;
  try { burns = burnsOfWeek(bdoc, w); } catch (e) { warnings.push(`burns: ${e.message}`); }
  if (burns) warnings.push(...burns.warnings);
  const bl = breakLeewayOfWeek({ source, w, startRev, endRev, now, id: round, ownerKeyPin });
  warnings.push(...bl.warnings);
  const metrics = metricsOfWeek(source.read(endRev, PATHS.metrics));
  const next = roadmapNow(source.read(endRev, PATHS.roadmap));
  const number = seriesNumber(week);
  const label = number ? `Leeway Week #${number}` : `Leeway Week ${week}`;
  const dates = weekDates(week);

  const d = { schema: 1, week, number, label, dates, inProgress: now < w.end, range: { start: iso(w.start), end: iso(w.end) }, generatedAt: iso(now), revs: { start: startRev, end: endRev, head: headRev }, npm, releases, git, burns, breakLeeway: bl, metrics, next, warnings };
  d.x = renderX(d);
  d.telegram = renderTelegram(d, { caption });
  d.claims = claimsOf(d);
  d.card = cardOf(d);
  for (const [i, p] of d.x.entries()) { assertWording(p, `X post ${i + 1}`); if (xLength(p) > X_LIMIT) throw new Error(`X post ${i + 1} is ${xLength(p)} characters`); }
  assertWording(d.telegram.text.replace(/<[^>]+>/g, ''), 'Telegram post');
  if (tgLength(d.telegram.text) > d.telegram.limit) throw new Error(`Telegram post is ${tgLength(d.telegram.text)} characters; the limit is ${d.telegram.limit}`);
  return d;
}

/* ---------- X thread ---------- */

export const plural = (n, word) => `${commas(n)} ${n === 1 ? word : `${word}s`}`;
/** The "Shipped" line of a week without a release ("so far" while the week is still running). */
export function noRelease(d) {
  if (d.releases.length) throw new Error('the week has releases: "no release" would contradict the claims table');
  const n = d.git.counted;
  if (!n) return d.inProgress ? 'Nothing new on main yet this week.' : 'A quiet week on main.';
  return `No release ${d.inProgress ? 'so far this week' : 'this week'}; ${plural(n, 'commit')} on main.`;
}

const metricText = (m) => m.items.filter((x) => x.known).map((x) => (x.id === 'github.stars' ? `${commas(x.value)} GitHub ${x.value === 1 ? 'star' : 'stars'}` : `${commas(x.value)} npm downloads in the last 7 days`)).join(' · ');
const burnWeekText = (b) => (b.week.count ? `${b.week.tokens} $LEEWAY burned this week in ${b.week.count} ${b.week.count === 1 ? 'burn' : 'burns'}.` : `No burns this week${b.covered ? '' : ' so far'}.`);
const burnTotalText = (b) => `Running total: ${b.total.tokens} $LEEWAY, ${b.total.pct} of total supply, ${b.total.count} burns`;
const snap = (b) => (b.snapshotAt ? `on-chain snapshot ${shortDay(Date.parse(b.snapshotAt))}` : 'on-chain snapshot');

/** Fits a post: drops items from the end of `items` until the post (with its number prefix) is within 280. */
function fit(prefix, build, items, min = 0) {
  let k = items.length;
  for (;;) {
    const text = build(items.slice(0, k));
    if (xLength(`${prefix}${text}`) <= X_LIMIT || k <= min) return { text, used: k };
    k--;
  }
}

export function renderX(d) {
  // 1: the header and the releases (full lines when they fit, else one phrase per product)
  const relLong = d.releases.map((r) => releaseLine(r));
  const p1items = relLong.length && relLong.length <= 2 && relLong.every((l) => l.length <= 100) ? relLong : releaseSummary(d.releases);
  const header = (items, n) => {
    const body = items.length ? `Shipped:\n${items.map((t) => `• ${t}`).join('\n')}` : noRelease(d);
    return `${d.label} · ${d.dates}\n\n${body}\n\nThe week in ${n} posts ↓`;
  };
  // 2: highlights by area
  const hl = d.git.highlights.map((h) => `• ${AREA_LABEL[h.area]}: ${shorten(h.text, 64)}`);
  const hasHl = hl.length > 0;
  // 3: burns
  const burnPost = d.burns ? `Burned\n\n${burnWeekText(d.burns)}\n${burnTotalText(d.burns)} (${snap(d.burns)}).\n\nVerify every burn: ${SITE}/token.html` : null;
  // 4: Break Leeway + metrics
  const m = metricText(d.metrics);
  const blPost = (items) => [d.breakLeeway.headline, d.breakLeeway.detail, d.breakLeeway.changeLine ? `Moves: ${d.breakLeeway.changeLine}.` : null, '', ...(items.length ? [`Public metrics (${d.metrics.week || d.week}): ${items[0]}`] : []), `${SITE}/break-leeway.html`].filter((x) => x !== null).join('\n').replace(/\n\n\n+/g, '\n\n');
  // 5: next
  const nextBuild = (items) => `Next, in roadmap order:\n${items.map((t) => `• ${t}`).join('\n')}\n\nRoadmap: ${REPO_BLOB}/${PATHS.roadmap}`;
  const nextItems = d.next.map((n) => cut(n.title, 60)).slice(0, 4);

  const n = 1 + (hasHl ? 1 : 0) + (burnPost ? 1 : 0) + 1 + (nextItems.length ? 1 : 0);
  const pre = (i) => `${i}/${n} `;
  const out = [];
  let i = 1;
  // a week with releases always names at least one of them (Z-D2): fit() never drops below one, and a post that
  // still does not fit is refused by buildDigest
  const p1 = fit(pre(i), (items) => header(items, n), p1items, p1items.length ? 1 : 0);
  out.push(`${pre(i++)}${p1.text}`);
  if (hasHl) out.push(`${pre(i++)}${fit(pre(i - 1), (items) => `Shipped on main\n${items.join('\n')}`, hl, 1).text}`);
  if (burnPost) out.push(`${pre(i++)}${burnPost}`);
  out.push(`${pre(i++)}${fit(pre(i - 1), blPost, m ? [m] : [], 0).text}`);
  if (nextItems.length) out.push(`${pre(i++)}${fit(pre(i - 1), nextBuild, nextItems, 1).text}`);
  return out;
}

/* ---------- Telegram ---------- */

const a = (href, text) => `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
export function renderTelegram(d, { caption = false } = {}) {
  const limit = caption ? TG_CAPTION : TG_MESSAGE;
  const e = escapeHtml;
  // newest three releases per product in full (with release notes), older ones in one "Also" line
  const fullRel = [], olderRel = [];
  for (const p of ['server', 'guard']) { const rs = d.releases.filter((r) => r.product === p); fullRel.push(...rs.slice(0, 3)); olderRel.push(...rs.slice(3)); }
  const build = ({ hl, next, metrics, areas, burnTx, rel }) => {
    const L = [`<b>${e(d.label)}</b> · ${e(d.dates)}`, ''];
    L.push('<b>Shipped</b>');
    if (d.releases.length && rel) {
      for (const r of fullRel) L.push(`• ${e(releaseLine(r))}${r.notesUrl ? ` (${a(r.notesUrl, 'release notes')})` : ''}`);
      if (olderRel.length) L.push(`• Also this week: ${e(olderRel.map((r) => `${r.product === 'guard' ? 'Guard ' : ''}${r.version}`).join(', '))}`);
    } else if (d.releases.length) for (const s of releaseSummary(d.releases)) L.push(`• ${e(s)}`);
    else L.push(e(noRelease(d)));
    if (areas && d.git.counted) L.push(`Commits on main by area: ${e(AREAS.filter((x) => d.git.byArea[x]).map((x) => `${AREA_LABEL[x]} ${d.git.byArea[x]}`).join(', '))}.`);
    for (const h of d.git.highlights.slice(0, hl)) L.push(`• ${e(AREA_LABEL[h.area])}: ${e(shorten(h.text, 110))} (${a(h.url, h.short)})`);
    if (d.burns) {
      L.push('', '<b>Burned</b>', e(burnWeekText(d.burns)));
      const txs = d.burns.week.txs;
      if (burnTx && txs.length) L.push(`Txs: ${txs.slice(0, 6).map((t, k) => a(t.url, `#${k + 1}`)).join(' ')}${txs.length > 6 ? ` and ${txs.length - 6} more in the ledger` : ''}`);
      L.push(`${e(burnTotalText(d.burns))} (${e(snap(d.burns))}). ${a(`${SITE}/token.html`, 'Burn ledger')}`);
    }
    L.push('', '<b>Break Leeway</b>', e(d.breakLeeway.headline));
    if (d.breakLeeway.detail) L.push(e(d.breakLeeway.detail));
    if (d.breakLeeway.changeLine) L.push(`Moves: ${e(d.breakLeeway.changeLine)}.`);
    L.push(a(`${SITE}/break-leeway.html`, 'leeway.icu/break-leeway'));
    const m = metricText(d.metrics);
    if (metrics && m) L.push('', `<b>Public metrics</b> (${e(d.metrics.week || d.week)})`, `${e(m)}. ${a(`${SITE}/metrics.html`, 'Metrics page')}`);
    if (next) { L.push('', '<b>Next</b> (roadmap order)'); for (const n of d.next.slice(0, next)) L.push(`• ${e(n.title)}`); }
    L.push('', `${a(SITE, 'leeway.icu')} · ${a(REPO, 'GitHub')}`);
    return L.join('\n');
  };
  // what goes first when the post is too long: burn tx links, highlights, the area counts, full release lines, roadmap
  // items, the metrics line
  const H = d.git.highlights.length, N = d.next.length;
  const steps = [{ hl: H, next: N, metrics: true, areas: true, burnTx: true, rel: true }];
  for (let hl = H; hl >= 0; hl--) steps.push({ hl, next: N, metrics: true, areas: true, burnTx: false, rel: true });
  steps.push({ hl: 0, next: N, metrics: true, areas: false, burnTx: false, rel: true });
  for (let next = N; next >= 0; next--) steps.push({ hl: 0, next, metrics: true, areas: false, burnTx: false, rel: false });
  steps.push({ hl: 0, next: 0, metrics: false, areas: false, burnTx: false, rel: false });
  for (const s of steps) { const text = build(s); if (tgLength(text) <= limit) return { text, limit, mode: caption ? 'caption' : 'message', length: tgLength(text) }; }
  const text = build(steps[steps.length - 1]);
  return { text, limit, mode: caption ? 'caption' : 'message', length: tgLength(text) };
}

/* ---------- claims ---------- */

const at = (d, rev, p) => `${p} @ ${String(rev).slice(0, 7)} (${REPO}/blob/${rev}/${p})`;
export function claimsOf(d) {
  const c = [];
  const add = (claim, source) => c.push({ claim, source });
  add(`Week ${d.week} = ${d.dates} (UTC, Monday to Sunday)`, 'ISO 8601 week; series starts 2026-W50 = #1 (community/digest/lib.mjs SERIES_START)');
  for (const r of d.releases) {
    add(`${r.product === 'guard' ? 'Leeway Guard' : 'Leeway'} ${r.version} in the week (${r.when})`, r.date ? `${at(d, d.revs.end, PATHS.changelog)}: heading "${r.line}"` : `heading "${r.line}" added by commit ${r.introducedBy.short} (${r.introducedBy.url})`);
    if (r.status) add(`Leeway Guard ${r.version}: ${r.status}`, `${at(d, d.revs.end, PATHS.changelog)}: heading status`);
    if (r.onNpm) add(`Leeway ${r.version} on npm`, `https://registry.npmjs.org/-/package/${PACKAGE}/dist-tags latest = ${d.npm.latest} (read ${d.npm.checkedAt || 'at build time'})`);
    if (r.notes) add(`Release notes v${r.version}`, at(d, d.revs.end, r.notes));
  }
  if (d.git.counted) add(`${plural(d.git.counted, 'commit')} on main in the week (${AREAS.filter((x) => d.git.byArea[x]).map((x) => `${AREA_LABEL[x]} ${d.git.byArea[x]}`).join(', ')})`, `git log --no-merges ${d.range.start}..${d.range.end} (bot commits and chores excluded; area = most changed files)`);
  for (const h of d.git.highlights) add(`${AREA_LABEL[h.area]}: ${h.text}`, `AUTHOR-WRITTEN, CHECK BEFORE POSTING: commit subject of ${h.short} (${h.url}), rule: ${h.kind}`);
  if (d.burns) {
    for (const t of d.burns.week.txs) add(`Burn ${t.time}`, `tx ${t.tx} (${t.url})`);
    add(`Burned this week: ${d.burns.week.tokens} $LEEWAY in ${d.burns.week.count} burns`, `${at(d, d.revs.head, PATHS.burns)}: burns with time in the week, burnSummary()`);
    add(`Running total: ${d.burns.total.tokens} $LEEWAY, ${d.burns.total.pct}, ${d.burns.total.count} burns`, `${at(d, d.revs.head, PATHS.burns)}: burns before ${d.range.end}, totalSupply, burnSummary(); snapshot ${d.burns.snapshotAt}`);
  } else add('Burns: not posted', `${PATHS.burns} absent or unreadable at ${String(d.revs.head).slice(0, 7)}`);
  const bl = d.breakLeeway;
  add(bl.headline, bl.program ? `${at(d, d.revs.end, bl.files.program)} manifest ${bl.program.manifest}, .sig verified against ${PATHS.bountyConfig} ownerPublicKey; status by roundStatus() at ${iso(Math.min(Date.parse(d.generatedAt), Date.parse(d.range.end) - 1000))}` : `no valid owner-signed ${bl.files.program} at ${String(d.revs.end).slice(0, 7)}`);
  if (bl.detail) add(`Break Leeway: ${bl.detail}`, bl.board ? `${at(d, d.revs.end, bl.files.board)} manifest ${bl.board.manifest} (seq ${bl.board.seq}), signature verified` : `no valid owner-signed ${bl.files.board} at ${String(d.revs.end).slice(0, 7)}`);
  if (bl.changeLine) add(`Break Leeway moves: ${bl.changeLine}`, `${bl.files.board} at ${String(d.revs.start).slice(0, 7)} vs ${String(d.revs.end).slice(0, 7)}`);
  for (const m of d.metrics.items) add(`${m.label}: ${m.known ? commas(m.value) : 'unknown (not posted)'}`, `${at(d, d.revs.end, PATHS.metrics)} week ${d.metrics.week ?? 'n/a'}${m.api ? `, source ${m.api}` : ''}${m.fetchedAt ? `, fetched ${m.fetchedAt}` : ''}`);
  if (d.next.length) add(`Next: ${d.next.map((n) => n.title).join(' · ')}`, `${at(d, d.revs.end, PATHS.roadmap)}: "## Now" headings not marked ✅, in order`);
  if (d.npm.mode !== 'ok') add('No "on npm" claim', d.npm.mode === 'offline' ? '--offline: the npm registry was not read' : 'the npm registry could not be read');
  return c;
}
export function claimsMarkdown(claims) {
  const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return ['| # | Claim | Source |', '|---|---|---|', ...claims.map((x, i) => `| ${i + 1} | ${cell(x.claim)} | ${cell(x.source)} |`)].join('\n');
}

/* ---------- the creative's data ---------- */

export function cardOf(d) {
  const shipped = [
    ...(d.releases.length <= 2 ? d.releases.map((r) => releaseLine(r)) : releaseSummary(d.releases)),
    ...d.git.highlights.map((h) => `${AREA_LABEL[h.area]} · ${shorten(h.text, 56)}`),
  ].slice(0, 4);
  return {
    series: 'Leeway Week', number: d.number, label: d.label, dates: d.dates, week: d.week,
    shipped: shipped.length ? shipped : [noRelease(d).replace(/\.$/, '')],
    burned: d.burns ? { weekTokens: d.burns.week.tokens, weekCount: d.burns.week.count, totalTokens: d.burns.total.tokens, pct: d.burns.total.pct, count: d.burns.total.count, snapshot: d.burns.snapshotAt ? shortDay(Date.parse(d.burns.snapshotAt)) : null, covered: d.burns.covered } : null,
    breakLeeway: { status: d.breakLeeway.status, label: d.breakLeeway.status === 'soon' ? 'Not open yet' : d.breakLeeway.label, headline: d.breakLeeway.headline, detail: d.breakLeeway.detail, top: d.breakLeeway.top },
    next: d.next.slice(0, 3).map((n) => n.title),
    metrics: d.metrics.items.filter((m) => m.known).map((m) => ({ label: m.id === 'github.stars' ? 'GitHub stars' : 'npm downloads · 7d', value: commas(m.value) })),
    metricsWeek: d.metrics.week,
  };
}

/* ---------- text output ---------- */

export function renderText(d) {
  const loud = d.warnings.filter((x) => /^WARNING/.test(x));
  const L = [...(loud.length ? [...loud.map((x) => `!!! ${x}`), ''] : []), `${d.label} · ${d.dates} (${d.week})`, `revisions: start ${String(d.revs.start).slice(0, 7)} · end ${String(d.revs.end).slice(0, 7)} · head ${String(d.revs.head).slice(0, 7)} · npm ${d.npm.mode === 'ok' ? `latest ${d.npm.latest}` : d.npm.mode}`, ''];
  L.push(`===== X thread (${d.x.length} posts) =====`);
  d.x.forEach((p, i) => { L.push(`--- ${i + 1}/${d.x.length} · ${xLength(p)}/${X_LIMIT}`, p); });
  L.push('', `===== Telegram (${d.telegram.mode}, ${d.telegram.length}/${d.telegram.limit}, parse_mode HTML) =====`, d.telegram.text, '', '===== Claims =====', claimsMarkdown(d.claims));
  if (d.warnings.length) L.push('', '===== Warnings =====', ...d.warnings.map((x) => `- ${x}`));
  return L.join('\n');
}
