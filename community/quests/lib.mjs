// Leeway activity quests: shared, deterministic helpers.
// Points are plain integers; token amounts are BigInt wei; no floats, no clocks inside the scoring.
// Reuses community/rewards (canonical JSON, manifest, TWAB math) and community/contest (exclusions, hash-chained log).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import {
  GENESIS, canonical, sha256, manifestOf, withManifest, stableJson, writeFileAtomic, isoToSec, toUnits, lc, isAddr,
} from '../rewards/lib.mjs';
import { appendEvent, excludedSet, readJson, writeJsonAtomic } from '../contest/lib.mjs';

export { GENESIS, canonical, sha256, manifestOf, withManifest, stableJson };
export const QHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_QCONFIG = path.join(QHERE, 'config.json');
export const DEFAULT_SURVEY = path.join(QHERE, 'survey.json');
export const DEFAULT_DATA = path.join(QHERE, 'data');
export const DEFAULT_OUT = path.join(QHERE, 'out');
export const DEFAULT_SITE = path.join(QHERE, '..', '..', 'site', 'leaderboard');
export const ENGINE = { name: 'leeway-community/quests', schema: 1 };

const stripMeta = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
const isNat = (n) => Number.isInteger(n) && n >= 0;

/* ---------- config ---------- */

export function loadQuestsConfig(file = DEFAULT_QCONFIG) {
  return normalizeQuestsConfig(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file)));
}

export function normalizeQuestsConfig(raw, baseDir = QHERE) {
  const cfg = stripMeta(raw);
  for (const k of ['channel', 'token', 'chainId', 'decimals', 'seasons']) if (cfg[k] === undefined) throw new Error(`quests config: missing "${k}"`);
  if (!isAddr(cfg.token)) throw new Error('quests config: token is not an address');
  cfg.token = getAddress(lc(cfg.token));
  cfg.wallet = { proof: 'signature', ...(cfg.wallet || {}) };
  if (!['signature', 'none'].includes(cfg.wallet.proof)) throw new Error('quests config: wallet.proof must be "signature" or "none"');
  cfg.github = { confirmedLabels: ['confirmed', 'bug-accepted'], minAccountAgeDays: 0, codeTtlHours: 24, ...stripMeta(cfg.github || {}) };
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(cfg.github.repo))) throw new Error('quests config: github.repo must be "owner/name"');
  cfg.announce = { messagesPerSecond: 20, ...(cfg.announce || {}) };
  if (!(cfg.announce.messagesPerSecond > 0 && cfg.announce.messagesPerSecond <= 25)) throw new Error('quests config: announce.messagesPerSecond must be in (0, 25] (Telegram allows ~30/s)');
  cfg.baseDir = baseDir;
  const ids = new Set();
  cfg.seasons = cfg.seasons.map((s0) => {
    const s = stripMeta(s0);
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(String(s.id))) throw new Error(`quests config: season id "${s.id}" must be [A-Za-z0-9._-]`);
    if (ids.has(s.id)) throw new Error(`quests config: duplicate season ${s.id}`);
    ids.add(s.id);
    if (isoToSec(s.end) <= isoToSec(s.start)) throw new Error(`quests config: season ${s.id} ends before it starts`);
    if (!Array.isArray(s.prizes) || !s.prizes.length) throw new Error(`quests config: season ${s.id} needs prizes`);
    s.prizes = [...s.prizes].sort((a, b) => a.rank - b.rank);
    s.prizes.forEach((p, i) => {
      if (p.rank !== i + 1) throw new Error(`quests config: season ${s.id} prize ranks must be 1..n without gaps`);
      if (toUnits(p.tokens, cfg.decimals) <= 0n) throw new Error(`quests config: season ${s.id} rank ${p.rank} prize must be positive`);
    });
    toUnits(s.minHoldTokens ?? '0', cfg.decimals);
    const p = s.points || {};
    const h = p.hold || {};
    if (h.curve === 'sqrt') { if (!isNat(h.scale) || !isNat(h.max)) throw new Error(`quests config: season ${s.id} hold.scale and hold.max must be integers`); }
    else if (h.curve === 'tiers') {
      if (!Array.isArray(h.tiers) || !h.tiers.length || !isNat(h.max)) throw new Error(`quests config: season ${s.id} hold tiers need tiers[] and max`);
      for (const t of h.tiers) { toUnits(t.minTokens, cfg.decimals); if (!isNat(t.points)) throw new Error('quests config: tier points must be integers'); }
    } else throw new Error(`quests config: season ${s.id} hold.curve must be "sqrt" or "tiers"`);
    const g = p.github || {};
    for (const [k, v] of [['telegram', p.telegram], ['survey', p.survey], ['github.star', g.star], ['github.confirmedIssue', g.confirmedIssue], ['github.mergedPr', g.mergedPr], ['github.maxConfirmedIssues', g.maxConfirmedIssues], ['github.maxMergedPrs', g.maxMergedPrs]]) {
      if (!isNat(v)) throw new Error(`quests config: season ${s.id} points.${k} must be a non-negative integer`);
    }
    return s;
  });
  return cfg;
}

export const findSeason = (cfg, id) => {
  const s = cfg.seasons.find((x) => x.id === String(id));
  if (!s) throw new Error(`season ${id} is not in quests config`);
  return s;
};
/** The season whose window contains t (ms), else null. */
export const activeSeason = (cfg, t) => cfg.seasons.find((s) => t >= Date.parse(s.start) && t < Date.parse(s.end)) || null;
/** Active season, else the next upcoming one, else the last one. */
export const currentSeason = (cfg, t) => activeSeason(cfg, t) || cfg.seasons.find((s) => t < Date.parse(s.start)) || cfg.seasons.at(-1);

export const prizesWei = (season, decimals) => season.prizes.map((p) => ({ rank: p.rank, wei: toUnits(p.tokens, decimals) }));

/** Addresses that can never rank: zero, token, excludedAddresses, exclusionsFile (rewards exclude[] + treasury). */
export const questsExcluded = (cfg) => excludedSet({ token: cfg.token, excludedAddresses: cfg.excludedAddresses, exclusionsFile: cfg.exclusionsFile }, cfg.baseDir || QHERE);

/* ---------- survey ---------- */

export function loadSurvey(file = DEFAULT_SURVEY) { return normalizeSurvey(JSON.parse(fs.readFileSync(file, 'utf8'))); }
export function normalizeSurvey(raw) {
  const s = stripMeta(raw);
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(String(s.id))) throw new Error('survey: id must be [A-Za-z0-9._-]{1,40}');
  if (!Array.isArray(s.questions) || !s.questions.length || s.questions.length > 20) throw new Error('survey: 1..20 questions');
  const qids = new Set();
  s.questions = s.questions.map((q) => {
    if (!/^[a-z0-9_]{1,20}$/.test(String(q.id)) || qids.has(q.id)) throw new Error(`survey: bad or duplicate question id ${q.id}`);
    qids.add(q.id);
    if (q.type === 'scale') {
      if (!(isNat(q.min) && isNat(q.max) && q.max > q.min && q.max - q.min <= 10)) throw new Error(`survey: ${q.id} scale needs min < max, at most 11 steps`);
      return { ...q, type: 'choice', options: Array.from({ length: q.max - q.min + 1 }, (_, i) => String(q.min + i)), scale: true };
    }
    if (q.type === 'choice') {
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 12) throw new Error(`survey: ${q.id} needs 2..12 options`);
      return q;
    }
    if (q.type === 'text') return { ...q, maxLength: Math.min(Number(q.maxLength) || 300, 1000) };
    throw new Error(`survey: ${q.id} type must be choice, scale or text`);
  });
  return s;
}
/** Free text: drop control characters (keep newlines), trim. Returns { value } or { error }. Never echoed back. */
export function cleanText(raw, maxLength) {
  // eslint-disable-next-line no-control-regex
  const v = String(raw).replace(/[\u0000-\u0009\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '').trim();
  if (!v) return { error: 'empty' };
  if ([...v].length > maxLength) return { error: 'too-long' };
  return { value: v };
}

/* ---------- points ---------- */

/** Integer square root (floor) of a non-negative BigInt, exact for any size. */
export function isqrt(n) {
  if (n < 0n) throw new Error('isqrt of a negative number');
  if (n < 2n) return n;
  // Newton's method from an overestimate (2^ceil(bits/2) >= sqrt(n)) decreases monotonically to floor(sqrt(n)).
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; }
}

/** Hold points from a TWAB in wei. sqrt: min(max, floor(sqrt(whole tokens) * scale / 100)). tiers: best tier reached, capped. */
export function holdPoints(twabWei, hold, decimals = 18) {
  const tokens = BigInt(twabWei) / 10n ** BigInt(decimals);
  let pts;
  if (hold.curve === 'sqrt') pts = isqrt(tokens * BigInt(hold.scale) * BigInt(hold.scale)) / 100n;
  else {
    pts = 0n;
    for (const t of hold.tiers) if (tokens >= BigInt(t.minTokens) && BigInt(t.points) > pts) pts = BigInt(t.points);
  }
  return Number(pts > BigInt(hold.max) ? BigInt(hold.max) : pts);
}
export function holdRuleText(hold) {
  if (hold.curve === 'sqrt') {
    const k = (hold.scale / 100).toFixed(2).replace(/\.?0+$/, '');
    return `floor(sqrt(average $LEEWAY held over the season, whole tokens)${k === '1' ? '' : ` x ${k}`}), max ${hold.max}`;
  }
  return `tiers by average $LEEWAY held over the season: ${hold.tiers.map((t) => `${t.minTokens}+ = ${t.points}`).join(', ')}; max ${hold.max}`;
}

/**
 * @param {{twab:bigint|string, telegramMember:boolean, surveyCompleted:boolean, github:null|{starred:boolean, confirmedIssues:number, mergedPrs:number}}} inp
 */
export function scoreEntry(inp, season, decimals = 18) {
  const p = season.points; const g = p.github;
  const hold = holdPoints(inp.twab ?? 0n, p.hold, decimals);
  const telegram = inp.telegramMember ? p.telegram : 0;
  const survey = inp.surveyCompleted ? p.survey : 0;
  const gh = inp.github || { starred: false, confirmedIssues: 0, mergedPrs: 0 };
  const github = (gh.starred ? g.star : 0) + Math.min(gh.confirmedIssues, g.maxConfirmedIssues) * g.confirmedIssue + Math.min(gh.mergedPrs, g.maxMergedPrs) * g.mergedPr;
  return { points: hold + telegram + survey + github, breakdown: { hold, telegram, survey, github } };
}

/** Deterministic order: points desc, earliest qualifying action, then lowercase address. */
export const compareEntries = (a, b) => (b.points - a.points)
  || (a.qualifiedAt < b.qualifiedAt ? -1 : a.qualifiedAt > b.qualifiedAt ? 1 : 0)
  || (lc(a.wallet) < lc(b.wallet) ? -1 : lc(a.wallet) > lc(b.wallet) ? 1 : 0);
export const rankEntries = (entries) => [...entries].sort(compareEntries).map((e, i) => ({ ...e, rank: i + 1 }));

/* ---------- bot store (private: Telegram ids, survey answers) ---------- */

export function openStore(dataDir = DEFAULT_DATA) {
  const f = {
    participants: path.join(dataDir, 'participants.json'),
    answers: path.join(dataDir, 'answers.json'),
    events: path.join(dataDir, 'events.jsonl'),
    snapshot: (season) => path.join(dataDir, `close-snapshot-${season}.json`),
  };
  return {
    files: f,
    participants: () => readJson(f.participants, { users: {} }),
    saveParticipants: (p) => writeJsonAtomic(f.participants, p),
    answers: () => readJson(f.answers, { surveys: {} }),
    saveAnswers: (a) => writeJsonAtomic(f.answers, a),
    event: (e) => appendEvent(f.events, e),
  };
}

/* ---------- GitHub (read-only, unauthenticated by default) ---------- */

export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const API = 'https://api.github.com';
const RAW = 'https://gist.githubusercontent.com/';

/**
 * Minimal read-only GitHub REST client. GITHUB_TOKEN is optional (higher rate limit), never required, and is only
 * ever sent to api.github.com. Stops with a clear error when the rate limit is exhausted instead of hammering.
 */
export function makeGithub({ fetchImpl = globalThis.fetch, token = process.env.GITHUB_TOKEN || null, now = Date.now } = {}) {
  const rl = { remaining: null, reset: null };
  const rateMsg = () => `GitHub API rate limit reached${rl.reset ? ` (resets ${new Date(rl.reset * 1000).toISOString()})` : ''}; try later or set GITHUB_TOKEN for a higher limit`;
  async function req(url, { accept = 'application/vnd.github+json', raw = false } = {}) {
    const isApi = url.startsWith(`${API}/`);
    if (!isApi && !url.startsWith(RAW)) throw new Error('github: refusing a non-GitHub URL');
    if (isApi && rl.remaining === 0 && rl.reset && rl.reset * 1000 > now()) throw new Error(rateMsg());
    const headers = { accept, 'user-agent': 'leeway-quests' };
    if (isApi) { headers['x-github-api-version'] = '2022-11-28'; if (token) headers.authorization = `Bearer ${token}`; }
    let r;
    try { r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) }); } catch (e) { throw new Error(`github: network error (${e.name})`); }
    const h = (k) => (r.headers && typeof r.headers.get === 'function' ? r.headers.get(k) : null);
    if (isApi && h('x-ratelimit-remaining') !== null) { rl.remaining = Number(h('x-ratelimit-remaining')); rl.reset = Number(h('x-ratelimit-reset')) || null; }
    if (r.status === 404) return { data: null };
    if ((r.status === 403 || r.status === 429) && (rl.remaining === 0 || h('retry-after'))) throw new Error(rateMsg());
    if (!r.ok) throw new Error(`github: HTTP ${r.status} for ${url.replace(API, '').split('?')[0]}`);
    if (raw) return { data: String(await r.text()).slice(0, 65_536) };
    return { data: await r.json(), link: h('link') };
  }
  const nextLink = (link) => /<([^>]+)>;\s*rel="next"/.exec(link || '')?.[1] || null;
  async function all(url, opts = {}, stop = null, maxPages = 50) {
    const out = []; let u = url;
    for (let i = 0; u && i < maxPages; i++) {
      const { data, link } = await req(u, opts);
      if (!Array.isArray(data)) break;
      out.push(...data);
      if (stop && stop(data)) break;
      u = nextLink(link);
    }
    return out;
  }
  const enc = encodeURIComponent;
  return {
    rateLimit: () => ({ ...rl }),
    user: async (login) => (await req(`${API}/users/${enc(login)}`)).data,
    gists: async (login) => (await req(`${API}/users/${enc(login)}/gists?per_page=10`)).data || [],
    gistRaw: async (url) => (await req(url, { raw: true, accept: 'text/plain' })).data,
    stargazers: (repo) => all(`${API}/repos/${repo}/stargazers?per_page=100`, { accept: 'application/vnd.github.star+json' }),
    issuesWithLabel: (repo, label, sinceIso) => all(`${API}/repos/${repo}/issues?state=all&labels=${enc(label)}&since=${enc(sinceIso)}&per_page=100`),
    issue: async (repo, n) => (await req(`${API}/repos/${repo}/issues/${Number(n)}`)).data,
    pull: async (repo, n) => (await req(`${API}/repos/${repo}/pulls/${Number(n)}`)).data,
    openPulls: (repo) => all(`${API}/repos/${repo}/pulls?state=open&per_page=100`, {}, null, 10),
    closedPulls: (repo, sinceIso) => all(`${API}/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`, {}, (page) => page.some((p) => String(p.updated_at) < sinceIso)),
  };
}

/**
 * Proof that the Telegram user controls a GitHub account: their one-time code must appear in the account's public
 * bio, or in one of its public gists (description, a file name, or the content of a small file in the 3 newest gists).
 * Returns { ok:true, id, login, where, createdAt } or { ok:false, reason }.
 */
export async function checkGithubProof(gh, login, code, { minAccountAgeDays = 0, nowMs = Date.now() } = {}) {
  if (!GITHUB_LOGIN.test(login)) return { ok: false, reason: 'invalid' };
  const u = await gh.user(login);
  if (!u || typeof u.id !== 'number') return { ok: false, reason: 'no-user' };
  if (u.type && u.type !== 'User') return { ok: false, reason: 'not-user' };
  const ageDays = (nowMs - Date.parse(u.created_at)) / 86_400_000;
  if (!(ageDays >= minAccountAgeDays)) return { ok: false, reason: 'too-new' };
  const base = { id: u.id, login: u.login, createdAt: u.created_at };
  if (String(u.bio || '').includes(code)) return { ok: true, where: 'bio', ...base };
  const gists = (await gh.gists(u.login)).filter((g) => g?.owner?.id === u.id);
  for (const g of gists) {
    if (String(g.description || '').includes(code)) return { ok: true, where: 'gist', ...base };
    if (Object.keys(g.files || {}).some((n) => n.includes(code))) return { ok: true, where: 'gist', ...base };
  }
  for (const g of gists.slice(0, 3)) {
    for (const file of Object.values(g.files || {}).slice(0, 3)) {
      if (!(file?.size <= 4096) || !String(file.raw_url || '').startsWith(RAW)) continue;
      if (String(await gh.gistRaw(file.raw_url)).includes(code)) return { ok: true, where: 'gist', ...base };
    }
  }
  return { ok: false, reason: 'no-code' };
}

/* ---------- outputs: leaderboard, site export, payout ---------- */

export const seasonDir = (outDir, id) => path.join(outDir, `season-${id}`);

/** Public, slim site shape (exact contract used by the leaderboard page). */
export function siteExport({ season, status, generatedAt, manifest, entries }) {
  const p = season.points;
  return {
    season: season.id,
    window: { start: season.start, end: season.end },
    status,
    generatedAt,
    manifest: manifest ?? null,
    prizes: season.prizes.map((x) => ({ rank: x.rank, tokens: String(x.tokens) })),
    points: {
      hold: holdRuleText(p.hold),
      telegram: p.telegram,
      survey: p.survey,
      github: { star: p.github.star, confirmedIssue: p.github.confirmedIssue, mergedPr: p.github.mergedPr },
    },
    leaderboard: entries.map((e) => ({
      rank: e.rank, wallet: getAddress(lc(e.wallet)), points: e.points,
      breakdown: { hold: e.breakdown.hold, telegram: e.breakdown.telegram, survey: e.breakdown.survey, github: e.breakdown.github },
      ...(e.inputs?.github?.login && { github: e.inputs.github.login }), // only present when the user opted in
    })),
    participants: entries.length,
  };
}

/** Write site/leaderboard/season-<id>.json and rebuild index.json + latest.json. */
export function writeSite(siteDir, slim, cfg) {
  writeFileAtomic(path.join(siteDir, `season-${slim.season}.json`), stableJson(slim));
  return rebuildSiteIndex(siteDir, cfg);
}
export function rebuildSiteIndex(siteDir, cfg) {
  const order = new Map(cfg.seasons.map((s, i) => [s.id, i]));
  const all = fs.readdirSync(siteDir).map((f) => /^season-(.+)\.json$/.exec(f)).filter(Boolean)
    .map((m) => ({ file: m[0], data: JSON.parse(fs.readFileSync(path.join(siteDir, m[0]), 'utf8')) }))
    .sort((a, b) => (order.get(a.data.season) ?? Infinity) - (order.get(b.data.season) ?? Infinity) || String(a.data.season).localeCompare(String(b.data.season), 'en', { numeric: true }));
  const index = { seasons: all.map(({ file, data }) => ({ season: data.season, window: data.window, status: data.status, participants: data.participants, manifest: data.manifest, file })) };
  writeFileAtomic(path.join(siteDir, 'index.json'), stableJson(index));
  if (all.length) writeFileAtomic(path.join(siteDir, 'latest.json'), stableJson(all.at(-1).data));
  return index;
}

/**
 * Payout file for the winners in the shared schema (community/rewards/pay.mjs accepts kind "quests"):
 * recipients in rank order, amount = configured prize for that rank, meta.ranks / meta.prizesWei by rank,
 * meta.seasonEndBlock for pay's on-chain double-pay scan.
 */
export function buildQuestsPayout(cfg, season, leaderboard) {
  const prizes = prizesWei(season, cfg.decimals);
  const winners = leaderboard.entries.slice(0, prizes.length);
  if (!winners.length) return null;
  const recipients = winners.map((e, i) => ({ address: getAddress(lc(e.wallet)), amount: prizes[i].wei.toString(), rank: i + 1 }));
  const total = recipients.reduce((s, r) => s + BigInt(r.amount), 0n);
  return withManifest({
    kind: 'quests', id: season.id, token: getAddress(lc(cfg.token)), chainId: cfg.chainId, decimals: cfg.decimals,
    total: total.toString(), recipients,
    meta: {
      season: season.id, window: { start: season.start, end: season.end }, seasonEndBlock: leaderboard.blocks.endBlock,
      ranks: recipients.map((r) => r.rank), prizesWei: recipients.map((r) => r.amount), leaderboardManifest: leaderboard.manifest,
    },
    prevManifest: GENESIS,
  });
}

/** Minutes for HTML replies: "2026-12-15 00:00 UTC". */
export const fmtUtc = (iso) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** "Too Many Requests: retry after 7" -> 7 */
export const retryAfterSec = (e) => { const m = /retry after (\d+)/i.exec(String(e?.message || e)); return m ? Number(m[1]) : null; };
export const isBlockedError = (e) => /Forbidden|bot was blocked|user is deactivated|chat not found/i.test(String(e?.message || e));
