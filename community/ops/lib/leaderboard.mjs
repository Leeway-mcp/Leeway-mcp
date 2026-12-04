// Users leaderboard for the dashboard: reads the PUBLIC JSON files the community tools already write into site/
// (the same files the site pages fetch), so the dashboard never shows anything the site does not:
//   site/leaderboard/latest.json   quests season (quests/season.mjs live|close): rank, wallet, points, breakdown, github
//   site/bounties/latest.json      bounties (bounties.mjs export): paid / in-review winners and their $LEEWAY
//   site/rewards/latest.json       holder rewards epoch (rewards/compute.mjs): holders -> amount (wei)
//   site/contest/winners.json      giveaway winners (contest/draw.mjs): [{ rank, address }]
// With demo: true the site's demo files are read instead (site/leaderboard/demo, site/bounties/demo, site/rewards/demo).
import fs from 'node:fs';
import path from 'node:path';

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const GH_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const E18 = 10n ** 18n;

function readJson(file) {
  try { return { status: 'ok', data: JSON.parse(fs.readFileSync(file, 'utf8')), mtime: fs.statSync(file).mtimeMs }; }
  catch (e) { return { status: e.code === 'ENOENT' ? 'missing' : 'error', error: e.code === 'ENOENT' ? null : String(e.message).slice(0, 120) }; }
}
const wholeTokens = (wei) => { try { return (BigInt(wei) / E18).toString(); } catch { return null; } };

export function sourcePaths(siteDir, demo = false) {
  return demo
    ? { quests: path.join(siteDir, 'leaderboard/demo/latest.json'), bounties: path.join(siteDir, 'bounties/demo/latest.json'), rewards: path.join(siteDir, 'rewards/demo/latest.json'), contest: path.join(siteDir, 'rewards/demo/winners.json') }
    : { quests: path.join(siteDir, 'leaderboard/latest.json'), bounties: path.join(siteDir, 'bounties/latest.json'), rewards: path.join(siteDir, 'rewards/latest.json'), contest: path.join(siteDir, 'contest/winners.json') };
}

/**
 * -> { demo, sources: [{ id, file, status, note }], rows: [{ rank, wallet, label, github, points, breakdown, sources[],
 *      bountyTokens, rewardTokens, contestWins }] }
 * Ranked by season points, then $LEEWAY from bounties, then holder rewards; users with only a contest win come last.
 */
export function loadLeaderboard(siteDir, { demo = false } = {}) {
  const files = sourcePaths(siteDir, demo);
  const users = new Map();
  const user = (key, label) => { const k = key.toLowerCase(); if (!users.has(k)) users.set(k, { wallet: ADDR_RE.test(key) ? key : null, label: label || key, github: null, points: 0, breakdown: null, sources: new Set(), bountyTokens: 0n, rewardTokens: 0n, contestWins: 0 }); return users.get(k); };
  const sources = [];

  const qs = readJson(files.quests);
  if (qs.status === 'ok' && Array.isArray(qs.data?.leaderboard)) {
    for (const r of qs.data.leaderboard) {
      if (!r || typeof r.wallet !== 'string' || !ADDR_RE.test(r.wallet) || !Number.isFinite(Number(r.points))) continue;
      const u = user(r.wallet); u.points += Number(r.points); u.sources.add('quests');
      if (r.breakdown && typeof r.breakdown === 'object') u.breakdown = Object.fromEntries(Object.entries(r.breakdown).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]));
      if (typeof r.github === 'string' && GH_RE.test(r.github)) u.github = r.github;
    }
    sources.push({ id: 'quests', file: files.quests, status: 'ok', note: `season ${qs.data.season ?? '?'} · ${qs.data.status ?? '?'} · ${qs.data.leaderboard.length} ranked${qs.data._demo ? ' · DEMO' : ''}` });
  } else sources.push({ id: 'quests', file: files.quests, status: qs.status === 'ok' ? 'error' : qs.status, note: qs.error || (qs.status === 'ok' ? 'no leaderboard array' : 'not published yet') });

  const bs = readJson(files.bounties);
  if (bs.status === 'ok' && Array.isArray(bs.data?.bounties)) {
    let n = 0;
    for (const b of bs.data.bounties) {
      if (!b?.winner || !['paid', 'in-review'].includes(b.status) || !/^\d{1,30}$/.test(String(b.tokens))) continue;
      const w = typeof b.winner.wallet === 'string' ? b.winner.wallet : null;
      const gh = typeof b.winner.github === 'string' && GH_RE.test(b.winner.github) ? b.winner.github : null;
      const key = w || (gh ? `github:${gh}` : null); if (!key) continue;
      const u = user(key, w || `@${gh}`); u.sources.add(b.status === 'paid' ? 'bounty' : 'bounty (in review)');
      if (gh) u.github = gh;
      if (b.status === 'paid') u.bountyTokens += BigInt(b.tokens);
      n++;
    }
    sources.push({ id: 'bounties', file: files.bounties, status: 'ok', note: `${n} awarded${bs.data._demo ? ' · DEMO' : ''}` });
  } else sources.push({ id: 'bounties', file: files.bounties, status: bs.status === 'ok' ? 'error' : bs.status, note: bs.error || 'not published yet' });

  const rs = readJson(files.rewards);
  if (rs.status === 'ok' && rs.data?.holders && typeof rs.data.holders === 'object') {
    let n = 0;
    for (const [addr, h] of Object.entries(rs.data.holders)) {
      if (!ADDR_RE.test(addr)) continue;
      const tk = wholeTokens(h?.amount); if (tk === null) continue;
      const u = user(addr); u.rewardTokens += BigInt(tk); u.sources.add(`holder rewards #${rs.data.id ?? '?'}`); n++;
    }
    sources.push({ id: 'rewards', file: files.rewards, status: 'ok', note: `epoch ${rs.data.id ?? '?'} · ${n} holders${rs.data._demo ? ' · DEMO' : ''}` });
  } else sources.push({ id: 'rewards', file: files.rewards, status: rs.status === 'ok' ? 'error' : rs.status, note: rs.error || 'not published yet' });

  const cs = readJson(files.contest);
  if (cs.status === 'ok' && Array.isArray(cs.data?.winners)) {
    let n = 0;
    for (const w of cs.data.winners) {
      const a = typeof w === 'string' ? w : w?.address;
      if (typeof a !== 'string' || !ADDR_RE.test(a)) continue;
      const u = user(a); u.contestWins++; u.sources.add(`contest ${cs.data.contest ?? ''}`.trim()); n++;
    }
    sources.push({ id: 'contest', file: files.contest, status: 'ok', note: `${n} winners${cs.data._demo ? ' · DEMO' : ''}` });
  } else sources.push({ id: 'contest', file: files.contest, status: cs.status === 'ok' ? 'error' : cs.status, note: cs.error || 'no draw yet' });

  const rows = [...users.values()]
    .sort((a, b) => b.points - a.points || (b.bountyTokens > a.bountyTokens ? 1 : b.bountyTokens < a.bountyTokens ? -1 : 0) || (b.rewardTokens > a.rewardTokens ? 1 : b.rewardTokens < a.rewardTokens ? -1 : 0) || b.contestWins - a.contestWins || a.label.localeCompare(b.label))
    .map((u, i) => ({ rank: i + 1, wallet: u.wallet, label: u.label, github: u.github, points: u.points, breakdown: u.breakdown, sources: [...u.sources], bountyTokens: u.bountyTokens.toString(), rewardTokens: u.rewardTokens.toString(), contestWins: u.contestWins }));
  return { demo, sources, rows };
}
