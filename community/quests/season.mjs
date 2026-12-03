#!/usr/bin/env node
// Season standings for the Leeway activity quests.
//
//   node quests/season.mjs live  --season s1     provisional standings -> site/leaderboard (status "live", manifest null)
//   node quests/season.mjs close --season s1     after the end: re-check Telegram membership, fetch GitHub, compute hold
//                                                 from chain -> quests/out/season-s1/leaderboard.json (+ manifest),
//                                                 payout.json (kind "quests", for rewards/pay.mjs) and the site export
//   node quests/season.mjs verify quests/out/season-s1/leaderboard.json [--recompute-hold] [--payout file]
//
// Options: --config <quests config> --rewards-config <file> --rpc <url> --cache <dir> --offline-fixture <file>
//          --data-dir <bot data> --out <dir> --site-dir <dir|none> --generated-at <ISO> --refresh (close: new snapshot)
//          --no-telegram (live: skip the membership check) --survey <file>
// Env: QUESTS_BOT_TOKEN or CONTEST_BOT_TOKEN (membership check; the bot must be a channel admin), GITHUB_TOKEN (optional).
//
// Hold points come only from public chain data (the same TWAB code as community/rewards), so anyone can recompute them.
// Telegram membership, survey completion and GitHub links come from the bot's private data and are frozen at close
// in quests/data/close-snapshot-<season>.json (gitignored: it holds Telegram ids), so re-running close is byte-identical.
import fs from 'node:fs';
import path from 'node:path';
import { getAddress } from 'viem';
import { balanceSeconds, isMain, isoToSec, parseArgs, toUnits, lc, writeFileAtomic, validatePayout } from '../rewards/lib.mjs';
import { makeSource } from '../rewards/compute.mjs';
import { isChannelMember, makeTelegram, readJson, writeJsonAtomic } from '../contest/lib.mjs';
import {
  DEFAULT_DATA, DEFAULT_OUT, DEFAULT_QCONFIG, DEFAULT_SITE, ENGINE, GENESIS, buildQuestsPayout, canonical, compareEntries, findSeason,
  holdRuleText, loadQuestsConfig, makeGithub, manifestOf, openStore, questsExcluded, rankEntries, scoreEntry, seasonDir, sha256, siteExport,
  stableJson, withManifest, writeSite,
} from './lib.mjs';

const ms = (iso) => Date.parse(iso);
const normIso = (iso) => new Date(iso).toISOString();
const sleep = (n) => (n > 0 ? new Promise((r) => setTimeout(r, n)) : Promise.resolve());

/* ---------- hold: TWAB over the season window, reusing the rewards indexer + balanceSeconds ---------- */

/**
 * @returns {{twab: Map<string,bigint>, startBlock:number|null, endBlock:number, start:string, end:string, effectiveEnd:string, transfers:number, logsDigest:string}}
 * Closed: window [start, end), endBlock = last block before end (must be confirmed). Live: window [start, head time].
 */
export async function computeHold({ ix, rewardsCfg, season, live = false, expectedChainId = 4663 }) {
  const cid = await ix.chainId();
  if (cid !== expectedChainId) throw new Error(`RPC chainId ${cid} != ${expectedChainId}`);
  const startSec = isoToSec(season.start); const endSec = isoToSec(season.end);
  const safe = await ix.safeHead();
  const firstAtEnd = await ix.blockAtOrAfter(endSec, rewardsCfg.deployBlock, safe);
  let endBlock; let effEnd;
  if (firstAtEnd !== null) { endBlock = firstAtEnd - 1; effEnd = endSec; } else {
    if (!live) throw new Error(`season ${season.id} has not ended at the confirmed head (block ${safe}); wait until ${season.end} + confirmations`);
    endBlock = safe; effEnd = Math.min(endSec, (await ix.blockTime(safe)) + 1);
  }
  const empty = { twab: new Map(), startBlock: null, endBlock, start: season.start, end: season.end, effectiveEnd: new Date(effEnd * 1000).toISOString(), transfers: 0, logsDigest: sha256(canonical([])) };
  if (effEnd <= startSec) return empty;
  const startBlock = await ix.blockAtOrAfter(startSec, rewardsCfg.deployBlock, firstAtEnd ?? safe);
  if (ix.indexedTo() < endBlock) await ix.syncLogs(endBlock);
  if (ix.indexedTo() < endBlock) throw new Error(`indexer stopped at ${ix.indexedTo()} < end block ${endBlock}`);
  const logs = ix.logs().filter((l) => l.block <= endBlock);
  await ix.ensureTimestamps(logs.map((l) => l.block));
  const { seconds } = balanceSeconds(logs, (n) => ix.blockTimeSync(n), startSec, effEnd);
  const duration = BigInt(effEnd - startSec);
  const twab = new Map([...seconds].map(([a, s]) => [a, s / duration]));
  const logsDigest = sha256(canonical(logs.map((l) => [l.block, l.logIndex, l.tx, l.from, l.to, l.value.toString()])));
  return { ...empty, twab, startBlock, transfers: logs.length, logsDigest };
}

/* ---------- inputs from the bot's private data ---------- */

/** Participants = Telegram users with a wallet linked before the season end. Private (holds Telegram ids). */
export function collectParticipants(store, season) {
  const users = store.participants().users; const answers = store.answers().surveys[season.surveyId] || {};
  const endMs = ms(season.end); const startMs = ms(season.start);
  return Object.entries(users)
    .filter(([, u]) => u.wallet && ms(u.wallet.linkedAt) < endMs)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([id, u]) => {
      const done = answers[id]?.completedAt;
      return {
        tgId: id, wallet: lc(u.wallet.address), firstLinkedAt: normIso(u.wallet.firstLinkedAt || u.wallet.linkedAt),
        surveyCompletedAt: done && ms(done) >= startMs && ms(done) < endMs ? normIso(done) : null,
        github: u.github && ms(u.github.verifiedAt) < endMs ? { id: u.github.id, login: u.github.login, verifiedAt: normIso(u.github.verifiedAt), public: u.github.public === true } : null,
      };
    });
}

/** Membership at close via getChatMember. Any failure (after retries) aborts: nobody loses points to an API error. */
export async function checkTelegram({ api, channel, participants, retries = 3, delayMs = 40 }) {
  const out = {};
  for (const p of participants) {
    let member; let lastErr;
    for (let i = 0; i < retries && member === undefined; i++) {
      try { member = await isChannelMember(api, channel, Number(p.tgId)); } catch (e) { lastErr = e; await sleep(delayMs * 10 * (i + 1)); }
    }
    if (member === undefined) throw new Error(`membership check failed after ${retries} tries (${lastErr?.message}); nothing written, run again`);
    out[p.tgId] = member;
    await sleep(delayMs);
  }
  return out;
}

/** Stars, maintainer-labelled issues opened in the window, PRs merged in the window, per linked GitHub account id. */
export async function fetchGithubEvidence({ gh, ghCfg, accounts, season }) {
  const ids = new Set(accounts.map((a) => a.id));
  const out = Object.fromEntries(accounts.map((a) => [String(a.id), { starredAt: null, issues: [], prs: [] }]));
  if (!ids.size) return out;
  const startMs = ms(season.start); const endMs = ms(season.end);
  const inWin = (iso) => iso && ms(iso) >= startMs && ms(iso) < endMs;
  for (const s of await gh.stargazers(ghCfg.repo)) {
    const id = s?.user?.id;
    if (ids.has(id) && s.starred_at && ms(s.starred_at) < endMs) out[String(id)].starredAt = normIso(s.starred_at);
  }
  const seen = new Set();
  for (const label of ghCfg.confirmedLabels) {
    for (const i of await gh.issuesWithLabel(ghCfg.repo, label, season.start)) {
      if (i.pull_request || !ids.has(i?.user?.id) || !inWin(i.created_at) || seen.has(i.number)) continue;
      if (!(i.labels || []).some((l) => ghCfg.confirmedLabels.includes(typeof l === 'string' ? l : l?.name))) continue;
      seen.add(i.number); out[String(i.user.id)].issues.push({ number: i.number, createdAt: normIso(i.created_at) });
    }
  }
  for (const p of await gh.closedPulls(ghCfg.repo, season.start)) {
    if (!ids.has(p?.user?.id) || !inWin(p.merged_at)) continue;
    out[String(p.user.id)].prs.push({ number: p.number, mergedAt: normIso(p.merged_at) });
  }
  for (const v of Object.values(out)) { v.issues.sort((a, b) => a.number - b.number); v.prs.sort((a, b) => a.number - b.number); }
  return out;
}

/* ---------- standings ---------- */

export function buildStandings({ qcfg, season, participants, telegram, github, hold }) {
  const excluded = questsExcluded(qcfg);
  const minHold = toUnits(season.minHoldTokens ?? '0', qcfg.decimals);
  const g = season.points.github;
  const counts = { linked: participants.length, excluded: 0, duplicate: 0, belowMinHold: 0, zeroPoints: 0 };
  const byWallet = new Map();
  for (const p of participants) byWallet.set(p.wallet, (byWallet.get(p.wallet) || 0) + 1);
  const entries = [];
  for (const p of participants) {
    if (excluded.has(p.wallet)) { counts.excluded++; continue; }
    if (byWallet.get(p.wallet) > 1) { counts.duplicate++; continue; } // defensive: the bot never allows it
    const twab = hold.twab.get(p.wallet) || 0n;
    if (twab < minHold || (minHold > 0n && twab === 0n)) { counts.belowMinHold++; continue; }
    const ev = p.github ? github[String(p.github.id)] : null;
    const counted = ev ? {
      starredAt: ev.starredAt,
      issues: [...ev.issues].sort((a, b) => ms(a.createdAt) - ms(b.createdAt) || a.number - b.number).slice(0, g.maxConfirmedIssues),
      prs: [...ev.prs].sort((a, b) => ms(a.mergedAt) - ms(b.mergedAt) || a.number - b.number).slice(0, g.maxMergedPrs),
    } : null;
    const ghIn = ev ? { starred: !!ev.starredAt, confirmedIssues: ev.issues.length, mergedPrs: ev.prs.length } : null;
    const inputs = { twab, telegramMember: telegram[p.tgId] === true, surveyCompleted: !!p.surveyCompletedAt, github: ghIn };
    const score = scoreEntry(inputs, season, qcfg.decimals);
    if (score.points === 0) { counts.zeroPoints++; continue; }
    // Earliest qualifying action: wallet link, survey completion, and each counted GitHub action.
    const times = [p.firstLinkedAt];
    if (p.surveyCompletedAt) times.push(p.surveyCompletedAt);
    if (counted && score.breakdown.github > 0) {
      times.push(p.github.verifiedAt);
      if (counted.starredAt && g.star > 0) times.push(counted.starredAt);
      if (g.confirmedIssue > 0) times.push(...counted.issues.map((i) => i.createdAt));
      if (g.mergedPr > 0) times.push(...counted.prs.map((x) => x.mergedAt));
    }
    const qualifiedAt = times.map(normIso).sort()[0];
    entries.push({
      wallet: getAddress(p.wallet), points: score.points, breakdown: score.breakdown, qualifiedAt,
      inputs: {
        twab: twab.toString(), telegramMember: inputs.telegramMember, surveyCompleted: inputs.surveyCompleted,
        github: ghIn ? { ...ghIn, ...(p.github.public && { login: p.github.login, starredAt: ev.starredAt, issues: ev.issues.map((i) => i.number), prs: ev.prs.map((x) => x.number) }) } : null,
      },
    });
  }
  return { entries: rankEntries(entries), counts };
}

export function buildLeaderboardDoc({ qcfg, season, standings, hold, snapshotAt, prevManifest = GENESIS }) {
  return withManifest({
    kind: 'quests-leaderboard', engine: ENGINE, season: season.id, window: { start: season.start, end: season.end },
    token: getAddress(lc(qcfg.token)), chainId: qcfg.chainId, decimals: qcfg.decimals,
    blocks: { startBlock: hold.startBlock, endBlock: hold.endBlock },
    params: {
      points: season.points, prizes: season.prizes, minHoldTokens: String(season.minHoldTokens ?? '0'), holdRule: holdRuleText(season.points.hold),
      github: { repo: qcfg.github.repo, confirmedLabels: qcfg.github.confirmedLabels }, surveyId: season.surveyId ?? null, channel: qcfg.channel,
      tieBreak: 'points desc, then earliest qualifying action (qualifiedAt), then lowercase wallet address',
    },
    entries: standings.entries, counts: { ...standings.counts, ranked: standings.entries.length },
    source: { transfers: hold.transfers, logsDigest: hold.logsDigest, toBlock: hold.endBlock },
    snapshotAt,
    prevManifest,
  });
}

/* ---------- commands ---------- */

function prevManifestFor(qcfg, season, outDir) {
  const i = qcfg.seasons.findIndex((s) => s.id === season.id);
  if (i <= 0) return GENESIS;
  const f = path.join(seasonDir(outDir, qcfg.seasons[i - 1].id), 'leaderboard.json');
  if (!fs.existsSync(f)) return GENESIS;
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (manifestOf(d) !== d.manifest) throw new Error(`previous season file ${f} fails its own manifest check`);
  return d.manifest;
}

/**
 * @param {object} o  { cmd: 'live'|'close', qcfg, seasonId, ix, rewardsCfg, store, telegramApi|null, gh, outDir, siteDir|null,
 *                      now, generatedAt, refresh, log, delayMs }
 */
export async function runSeason(o) {
  const { cmd, qcfg, ix, rewardsCfg, store, telegramApi = null, gh, outDir = DEFAULT_OUT, siteDir = DEFAULT_SITE, now = Date.now, log = () => {}, delayMs = 40 } = o;
  const season = findSeason(qcfg, o.seasonId);
  const generatedAt = o.generatedAt || new Date(now()).toISOString();
  const dir = seasonDir(outDir, season.id);
  const lbFile = path.join(dir, 'leaderboard.json');

  if (cmd === 'live') {
    if (fs.existsSync(lbFile)) throw new Error(`season ${season.id} is closed (${lbFile} exists); live export refused`);
    const participants = collectParticipants(store, season);
    let telegram = {};
    if (telegramApi) telegram = await checkTelegram({ api: telegramApi, channel: qcfg.channel, participants, delayMs });
    else log('  telegram: no bot token, membership not checked (telegram points 0 in this provisional snapshot)');
    const github = gh ? await fetchGithubEvidence({ gh, ghCfg: qcfg.github, accounts: participants.filter((p) => p.github).map((p) => p.github), season }) : {};
    const hold = await computeHold({ ix, rewardsCfg, season, live: true, expectedChainId: qcfg.chainId });
    const standings = buildStandings({ qcfg, season, participants, telegram, github, hold });
    const slim = siteExport({ season, status: 'live', generatedAt, manifest: null, entries: standings.entries });
    if (siteDir) writeSite(siteDir, slim, qcfg);
    return { season, standings, slim, hold };
  }

  if (cmd !== 'close') throw new Error(`unknown command ${cmd}`);
  if (now() < ms(season.end)) throw new Error(`season ${season.id} ends ${season.end}; close refused`);
  const snapFile = store.files.snapshot(season.id);
  let snap = !o.refresh ? readJson(snapFile, null) : null;
  if (!snap) {
    const participants = collectParticipants(store, season);
    if (!telegramApi) throw new Error('close needs QUESTS_BOT_TOKEN or CONTEST_BOT_TOKEN to re-check channel membership');
    const telegram = await checkTelegram({ api: telegramApi, channel: qcfg.channel, participants, delayMs });
    const github = await fetchGithubEvidence({ gh, ghCfg: qcfg.github, accounts: participants.filter((p) => p.github).map((p) => p.github), season });
    snap = { season: season.id, takenAt: new Date(now()).toISOString(), participants, telegram, github };
    writeJsonAtomic(snapFile, snap);
    store.event({ at: snap.takenAt, type: 'season-snapshot', season: season.id, participants: participants.length, refresh: !!o.refresh });
    log(`  snapshot: ${participants.length} participants, telegram re-checked, GitHub fetched -> ${snapFile}`);
  } else log(`  reusing snapshot ${snapFile} (taken ${snap.takenAt}); --refresh to take a new one`);
  const hold = await computeHold({ ix, rewardsCfg, season, live: false, expectedChainId: qcfg.chainId });
  const standings = buildStandings({ qcfg, season, participants: snap.participants, telegram: snap.telegram, github: snap.github, hold });
  const doc = buildLeaderboardDoc({ qcfg, season, standings, hold, snapshotAt: snap.takenAt, prevManifest: prevManifestFor(qcfg, season, outDir) });
  writeFileAtomic(lbFile, stableJson(doc));
  const payout = buildQuestsPayout(qcfg, season, doc);
  if (payout) {
    const errs = validatePayout(payout);
    if (errs.length) throw new Error(`internal: invalid payout file: ${errs.join('; ')}`);
    writeFileAtomic(path.join(dir, 'payout.json'), stableJson(payout));
  }
  const slim = siteExport({ season, status: 'closed', generatedAt, manifest: doc.manifest, entries: doc.entries });
  if (siteDir) writeSite(siteDir, slim, qcfg);
  return { season, doc, payout, slim, hold };
}

/**
 * Anyone: re-check a published leaderboard.json against the config: manifest, every score from its inputs,
 * ranking order, exclusions, minimum hold, and optionally the TWAB of every wallet from the chain and the payout file.
 */
export async function verifyLeaderboard(doc, qcfg, { hold = null, payout = null } = {}) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });
  add('manifest matches content', manifestOf(doc) === doc.manifest);
  let season = null;
  try { season = findSeason(qcfg, doc.season); } catch (e) { add('season is in config', false, e.message); }
  if (season) {
    add('points, prizes and minimum hold match the config', canonical(doc.params.points) === canonical(season.points) && canonical(doc.params.prizes) === canonical(season.prizes)
      && doc.params.minHoldTokens === String(season.minHoldTokens ?? '0') && doc.window.start === season.start && doc.window.end === season.end);
    const bad = doc.entries.filter((e) => {
      const s = scoreEntry({ ...e.inputs, twab: BigInt(e.inputs.twab) }, season, qcfg.decimals);
      return s.points !== e.points || canonical(s.breakdown) !== canonical(e.breakdown);
    });
    add('every score recomputes from its inputs', !bad.length, bad.map((e) => e.wallet).join(', '));
    const sorted = [...doc.entries].sort(compareEntries);
    add('ranking order is deterministic (points, qualifiedAt, address) and ranks are 1..n',
      sorted.every((e, i) => e === doc.entries[i]) && doc.entries.every((e, i) => e.rank === i + 1));
    const ex = questsExcluded(qcfg);
    add('no excluded wallet ranks', doc.entries.every((e) => !ex.has(lc(e.wallet))));
    const minHold = toUnits(season.minHoldTokens ?? '0', qcfg.decimals);
    add('every ranked wallet meets the minimum hold', doc.entries.every((e) => BigInt(e.inputs.twab) >= minHold));
    if (hold) {
      const diff = doc.entries.filter((e) => (hold.twab.get(lc(e.wallet)) || 0n).toString() !== e.inputs.twab);
      add('TWAB of every ranked wallet recomputed from chain', !diff.length && hold.endBlock === doc.blocks.endBlock && hold.logsDigest === doc.source.logsDigest, diff.map((e) => e.wallet).join(', '));
    }
    if (payout) {
      const want = buildQuestsPayout(qcfg, season, doc);
      add('payout file = configured prize per rank for the top wallets', !!want && canonical(want) === canonical(payout));
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

/* ---------- CLI ---------- */
if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const log = (m) => console.error(m);
  try {
    const qcfg = loadQuestsConfig(args.config ? path.resolve(args.config) : DEFAULT_QCONFIG);
    const rewardsCfgPath = args['rewards-config'] ? path.resolve(args['rewards-config']) : path.resolve(qcfg.baseDir, qcfg.rewardsConfig || '../rewards/config.json');
    const source = () => makeSource({ configPath: rewardsCfgPath, fixturePath: args['offline-fixture'], rpcUrl: args.rpc, cacheDir: args.cache, log });
    if (cmd === 'verify') {
      const file = args._[1];
      if (!file) throw new Error('usage: node quests/season.mjs verify <leaderboard.json> [--recompute-hold] [--payout payout.json]');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      let hold = null;
      if (args['recompute-hold']) { const { config, ix } = source(); hold = await computeHold({ ix, rewardsCfg: config, season: findSeason(qcfg, doc.season), expectedChainId: qcfg.chainId }); }
      const payout = args.payout ? JSON.parse(fs.readFileSync(args.payout, 'utf8')) : null;
      const v = await verifyLeaderboard(doc, qcfg, { hold, payout });
      for (const c of v.checks) console.log(`${c.ok ? '✓' : '✕'} ${c.name}${c.detail ? `  · ${c.detail}` : ''}`);
      console.log(v.ok ? `OK: season ${doc.season} leaderboard verifies (manifest ${doc.manifest})` : 'MISMATCH');
      process.exit(v.ok ? 0 : 1);
    }
    if (!['live', 'close'].includes(cmd) || !args.season) throw new Error('usage: node quests/season.mjs live|close --season <id> | verify <leaderboard.json>');
    const { config: rewardsCfg, ix } = source();
    const tgToken = process.env.QUESTS_BOT_TOKEN || process.env.CONTEST_BOT_TOKEN;
    const telegramApi = tgToken && !args['no-telegram'] ? makeTelegram(tgToken) : null;
    const r = await runSeason({
      cmd, qcfg, seasonId: args.season, ix, rewardsCfg, store: openStore(args['data-dir'] ? path.resolve(args['data-dir']) : DEFAULT_DATA),
      telegramApi, gh: makeGithub(), outDir: args.out ? path.resolve(args.out) : DEFAULT_OUT,
      siteDir: args['site-dir'] === 'none' ? null : args['site-dir'] ? path.resolve(args['site-dir']) : DEFAULT_SITE,
      generatedAt: args['generated-at'], refresh: !!args.refresh, log,
    });
    const top = (r.doc?.entries || r.standings.entries).slice(0, 10);
    console.log(`season ${r.season.id} ${cmd}: ${top.length ? '' : 'nobody ranked yet'}`);
    for (const e of top) console.log(`  #${e.rank} ${e.wallet} ${e.points} pts (hold ${e.breakdown.hold}, tg ${e.breakdown.telegram}, survey ${e.breakdown.survey}, gh ${e.breakdown.github})`);
    if (r.doc) console.log(`manifest ${r.doc.manifest}${r.payout ? `\npayout   ${path.join(seasonDir(args.out ? path.resolve(args.out) : DEFAULT_OUT, r.season.id), 'payout.json')} (manifest ${r.payout.manifest})` : '\nno payout (nobody ranked)'}`);
  } catch (e) { console.error(`✕ ${e.message}`); process.exit(1); }
}
