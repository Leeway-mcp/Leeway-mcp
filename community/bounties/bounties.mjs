#!/usr/bin/env node
// Leeway bounties: owner CLI. Read-only towards GitHub and the chain; it never pays anything itself.
//
//   node bounties/bounties.mjs list                                  registry + awards + sync cache (owner terminal)
//   node bounties/bounties.mjs sync  [--site-dir d|none]             read the labelled issues + open/merged PRs from the
//                                                                    public GitHub API, mark paid bounties from the pay
//                                                                    journals, write site/bounties/latest.json
//   node bounties/bounties.mjs award <id> --github <login> --pr <n>  choose the winner: the GitHub account (resolved to its
//                                    [--no-pr] [--replace]           numeric id) must be linked in the bot (/github) AND have
//                                                                    a signature-proven wallet (/link); --pr must be merged
//                                                                    and authored by that account. Writes awards.json (commit it)
//   node bounties/bounties.mjs payout <id>[,<id>…] [--out file]      payout file, kind "bounty", for rewards/pay.mjs
//   node bounties/bounties.mjs export [--site-dir d]                 offline: journals → paid, then the site file
//
// Options: --registry <bounties.json> --awards <awards.json> --data-dir <dir> --quests-data <dir>
//          --journals <rewards/payouts> --rpc <url> --allow-placeholders (sync/export: local demos only)
// Env: GITHUB_TOKEN (optional, higher rate limit; read-only use).
import path from 'node:path';
import { getAddress } from 'viem';
import { isMain, parseArgs, lc, stableJson, writeFileAtomic, rejectList, isAddr, loadConfig as loadRewardsConfig } from '../rewards/lib.mjs';
import { makeRpc } from '../contest/lib.mjs';
import { GITHUB_LOGIN, makeGithub } from '../quests/lib.mjs';
import {
  DEFAULT_AWARDS, DEFAULT_BDATA, DEFAULT_BSITE, DEFAULT_PAY_JOURNALS, DEFAULT_QUESTS_DATA, DEFAULT_REGISTRY, buildBountyPayout, findBounty,
  journalTxHashes, linkedWinner, loadQuestsUsers, loadRegistry, openBountyStore, paidFromJournals, reconcilePaid, registryExcluded, siteExport,
  syncFromGithub, writeSite,
} from './lib.mjs';

const WHY = {
  'no-github': 'that GitHub account is not linked in the bot. The winner must send /github <login> to the bot (code in bio or gist) first',
  'no-wallet': 'the Telegram user who linked that GitHub account has no wallet linked. They must send /link 0xWallet and sign the message',
  'no-signature': 'the linked wallet was not proven with a signature (wallet.proof != "signature"). They must re-link with /link and sign',
};

/** Wallets that can never win: registry exclusions, rewards exclusions + treasury, zero, dEaD, the token. */
export function bountyExcluded(reg, rewardsCfg = null) {
  const set = registryExcluded(reg);
  if (rewardsCfg) for (const a of rejectList(rewardsCfg).keys()) set.add(a);
  return set;
}

/**
 * Record the winner of a bounty. Owner-only by construction (it runs on the owner's machine against private data).
 * treasuryTransfers(fromBlock) -> [{ to, value, txHash, block }] (read-only Transfer(from = treasury) scan) is required
 * for --replace: the previous winners must not have been paid already (a lost journal must not allow a second payment).
 * @returns {{ok:boolean, message:string, award?:object}}
 */
export async function awardBounty({
  reg, store, users, gh, chainHead, id, login, pr = null, noPr = false, replace = false, excluded = bountyExcluded(reg),
  journalDir = DEFAULT_PAY_JOURNALS, treasuryTransfers = null, now = Date.now,
}) {
  const no = (message) => ({ ok: false, message });
  const b = findBounty(reg, id);
  if (!b) return no(`bounty ${id} is not in the registry`);
  if (b.cancelled) return no(`bounty ${id} is cancelled`);
  if (b.placeholder) return no(`bounty ${id} is a PLACEHOLDER example: replace it with a real entry first`);
  if (!GITHUB_LOGIN.test(String(login || ''))) return no('--github must be a valid GitHub login');
  const rec = store.state().bounties[id];
  if (!rec || !rec.status || rec.status === 'unlisted') return no(`bounty ${id} is not listed on GitHub (issue #${b.issue} must carry the "${reg.label}" label); run sync first`);
  const aw = store.awards(); const prev = aw.bounties[id] || null;
  if (prev?.paid || paidFromJournals(journalDir).has(id)) return no(`bounty ${id} is already paid`);
  if (prev?.wallet && !replace) return no(`bounty ${id} already has a winner (${prev.githubLogin}); pass --replace to change it before payment`);
  // Resolve the login to its numeric id NOW: stored logins can be renamed or re-registered by someone else.
  const ghUser = await gh.user(login);
  if (!ghUser || !Number.isInteger(ghUser.id)) return no(`GitHub account ${login} was not found`);
  const w = linkedWinner(users, { githubId: ghUser.id });
  if (!w.ok) return no(WHY[w.reason]);
  if (excluded.has(lc(w.wallet))) return no(`the winner's linked wallet ${w.wallet} is an excluded address (team, treasury, pool, burn)`);
  if (!noPr) {
    if (!(Number.isInteger(pr) && pr > 0)) return no('pass --pr <number> (the merged pull request), or --no-pr for work that is not a pull request');
    const p = await gh.pull(reg.repo, pr);
    if (!p) return no(`pull request #${pr} was not found in ${reg.repo}`);
    if (!p.merged_at) return no(`pull request #${pr} is not merged`);
    if (p.user?.id !== ghUser.id) return no(`pull request #${pr} was opened by ${p.user?.login ?? 'someone else'}, not by ${ghUser.login}`);
  }
  if (prev?.wallet) {
    // --replace: every earlier winner's wallet must not have received this amount from the treasury since the first award,
    // unless that transfer is already recorded for another payout in a journal.
    if (!treasuryTransfers) return no('--replace needs the treasury transfer scan (config.treasury set and an RPC); refusing without it');
    const firstBlock = prev.firstAwardBlock ?? prev.awardedBlock;
    const wallets = new Set([prev, ...(prev.history || [])].map((x) => lc(x.wallet)));
    const used = journalTxHashes(journalDir);
    const hits = (await treasuryTransfers(firstBlock)).filter((t) => wallets.has(lc(t.to)) && BigInt(t.value) === b.wei && !used.has(lc(t.txHash)));
    if (hits.length) return no(`an earlier winner of ${id} already received ${b.tokens} LEEWAY from the treasury (${hits.map((h) => h.txHash).join(', ')}) and no journal explains it; record that payment (pay.mjs --accept-chain-match) instead of replacing the winner`);
  }
  const awardedBlock = await chainHead();
  if (!(Number.isInteger(awardedBlock) && awardedBlock > 0)) return no('could not read the current block from the chain');
  const at = new Date(now()).toISOString();
  const award = {
    issue: b.issue, githubId: ghUser.id, githubLogin: ghUser.login, wallet: w.wallet, pr: noPr ? null : pr, awardedAt: at, awardedBlock,
    firstAwardBlock: prev?.wallet ? (prev.firstAwardBlock ?? prev.awardedBlock) : awardedBlock,
    history: prev?.wallet ? [...(prev.history || []), { githubId: prev.githubId, githubLogin: prev.githubLogin, wallet: prev.wallet, pr: prev.pr, awardedAt: prev.awardedAt, awardedBlock: prev.awardedBlock }] : [],
    paid: null,
  };
  aw.bounties[id] = award;
  store.saveAwards(aw);
  const st = store.state(); st.bounties[id].status = 'in-review'; store.save(st);
  store.event({ at, type: prev?.wallet ? 'bounty-award-replace' : 'bounty-award', bounty: id, githubId: award.githubId, wallet: award.wallet, pr: award.pr, awardedBlock, ...(prev?.wallet && { previous: prev.githubId }) });
  return { ok: true, award, message: `bounty ${id} (#${b.issue}, ${b.tokens} LEEWAY) awarded to ${award.githubLogin} (id ${award.githubId}) → ${award.wallet} at block ${awardedBlock}. Commit ${path.basename(store.files.awards)} now.` };
}

/** Journals → paid, then the public site file. */
export function runExport({ reg, store, users, siteDir, journalDir = DEFAULT_PAY_JOURNALS, now = Date.now, allowPlaceholders = false }) {
  const marked = reconcilePaid(store, journalDir, now);
  const slim = siteExport(reg, store.state(), store.awards(), users, new Date(now()).toISOString(), { allowPlaceholders });
  const file = siteDir ? writeSite(siteDir, slim) : null;
  return { marked, slim, file };
}

export async function runSync({ reg, store, users, gh, siteDir, journalDir = DEFAULT_PAY_JOURNALS, now = Date.now, allowPlaceholders = false }) {
  const st = await syncFromGithub({ reg, gh, store, now });
  return { state: st, ...runExport({ reg, store, users, siteDir, journalDir, now, allowPlaceholders }) };
}

export function makePayout({ reg, store, ids, out }) {
  const doc = buildBountyPayout(reg, store.awards(), ids);
  const file = out || path.join(store.files.payouts, `bounty-${doc.id}.json`);
  writeFileAtomic(file, stableJson(doc));
  return { doc, file };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, arg] = args._;
  const say = (s) => console.log(s);
  try {
    const reg = loadRegistry(args.registry || DEFAULT_REGISTRY);
    const store = openBountyStore(args['data-dir'] || DEFAULT_BDATA, { awardsFile: args.awards || DEFAULT_AWARDS });
    const users = loadQuestsUsers(args['quests-data'] || DEFAULT_QUESTS_DATA);
    const journalDir = args.journals || DEFAULT_PAY_JOURNALS;
    const siteDir = args['site-dir'] === 'none' ? null : args['site-dir'] || DEFAULT_BSITE;
    const allowPlaceholders = !!args['allow-placeholders'];
    const ph = reg.bounties.filter((b) => b.placeholder).length;
    if (ph) console.error(`! ${ph} registry entr${ph === 1 ? 'y is a' : 'ies are'} PLACEHOLDER example${ph === 1 ? '' : 's'}: never published, shown or paid`);
    if (cmd === 'list') {
      const st = store.state(); const aw = store.awards().bounties;
      say(`registry ${reg.repo} label "${reg.label}", ${reg.bounties.length} bounties, last sync ${st.syncedAt || 'never'}`);
      for (const b of reg.bounties) {
        const r = st.bounties[b.id] || {}; const a = aw[b.id];
        say(`  ${b.id.padEnd(24)} #${String(b.issue).padEnd(5)} ${b.tokens.padStart(9)} LEEWAY  ${(a?.paid ? 'paid' : r.status || 'not synced').padEnd(10)} ${b.placeholder ? 'PLACEHOLDER ' : ''}${a?.wallet ? `winner ${a.githubLogin} (id ${a.githubId}) ${a.wallet}` : ''}${a?.history?.length ? ` [${a.history.length} replaced]` : ''}${a?.paid ? ` paid ${a.paid.txHash}` : ''}`);
      }
      if (st.unregistered?.length) say(`  labelled but NOT in the registry (no amount, not listed): ${st.unregistered.map((n) => `#${n}`).join(', ')}`);
    } else if (cmd === 'sync') {
      const r = await runSync({ reg, store, users, gh: makeGithub({}), siteDir, journalDir, allowPlaceholders });
      say(`synced ${reg.bounties.length} bounties${r.marked.length ? `, newly paid: ${r.marked.join(', ')} (commit awards.json)` : ''}${r.file ? `; wrote ${r.file}` : ''}`);
      say(`  public: ${Object.entries(r.slim.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      if (r.state.unregistered?.length) say(`  ! labelled issues not in the registry (ignored): ${r.state.unregistered.map((n) => `#${n}`).join(', ')}`);
    } else if (cmd === 'export') {
      const r = runExport({ reg, store, users, siteDir, journalDir, allowPlaceholders });
      say(`${r.marked.length ? `newly paid: ${r.marked.join(', ')} (commit awards.json); ` : ''}${r.file ? `wrote ${r.file}` : 'site export skipped'}`);
    } else if (cmd === 'award') {
      if (!arg) throw new Error('usage: award <id> --github <login> (--pr <n> | --no-pr) [--replace]');
      const rpc = makeRpc(args.rpc || reg.rpc);
      const chainHead = async () => { const cid = await rpc.chainId(); if (cid !== reg.chainId) throw new Error(`RPC chainId ${cid} != ${reg.chainId}`); return rpc.blockNumber(); };
      let rewardsCfg = null; try { rewardsCfg = loadRewardsConfig(); } catch { /* exclusions file still applies */ }
      let treasuryTransfers = null;
      if (rewardsCfg && isAddr(rewardsCfg.treasury)) {
        const { viemChain } = await import('../rewards/pay.mjs');
        const ch = viemChain({ rpc: args.rpc || reg.rpc, chainId: reg.chainId });
        treasuryTransfers = (from) => ch.transfersFrom(reg.token, rewardsCfg.treasury, from);
      }
      const r = await awardBounty({
        reg, store, users, gh: makeGithub({}), chainHead, id: arg, login: args.github, pr: args.pr !== undefined ? Number(args.pr) : null,
        noPr: !!args['no-pr'], replace: !!args.replace, excluded: bountyExcluded(reg, rewardsCfg), journalDir, treasuryTransfers,
      });
      say(`${r.ok ? '✓' : '✕'} ${r.message}`);
      if (r.ok && siteDir) { runExport({ reg, store, users, siteDir, journalDir, allowPlaceholders }); say(`  site file updated: ${path.join(siteDir, 'latest.json')}`); }
      process.exit(r.ok ? 0 : 1);
    } else if (cmd === 'payout') {
      if (!arg) throw new Error('usage: payout <id>[,<id>…] [--out file]');
      reconcilePaid(store, journalDir);
      const { doc, file } = makePayout({ reg, store, ids: String(arg).split(','), out: typeof args.out === 'string' ? args.out : null });
      const aw = store.awards().bounties;
      say(`✓ payout ${doc.id}: ${doc.recipients.length} recipient(s), total ${BigInt(doc.total) / 10n ** 18n} LEEWAY`);
      for (const r of doc.recipients) say(`  ${r.bounty.padEnd(24)} ${getAddress(r.address)}  ${BigInt(r.amount) / 10n ** 18n} LEEWAY  GitHub ${aw[r.bounty].githubLogin} (id ${aw[r.bounty].githubId})`);
      say(`  file     ${file}`);
      say(`  manifest ${doc.manifest}`);
      say('next: commit bounties.json + awards.json, then');
      say(`      node rewards/pay.mjs ${file}   (dry run), then --send --expect-manifest ${doc.manifest} --key-file …`);
    } else {
      console.error('usage: node bounties/bounties.mjs list | sync | export | award <id> --github <login> --pr <n> | payout <id>[,<id>…]');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
