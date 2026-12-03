#!/usr/bin/env node
// Provably fair draw for the Leeway contest. Read-only on chain: it never sends a transaction.
//
//   node contest/draw.mjs recheck  after close: re-check channel membership of every entrant (needs CONTEST_BOT_TOKEN)
//   node contest/draw.mjs commit   after recheck: freeze the public list, pick a future draw block, publish commitHash
//   node contest/draw.mjs draw     once the draw block exists (+ confirmations): pick winners
//   node contest/draw.mjs verify   anyone: recompute everything from public files + the RPC
//
// Options: --config <file> --dir <data dir> --site <site/contest dir | none> --rpc <url> --force
//          verify only: --entries <file> --commit <file> --winners <payout file> --public <site winners file>
//                       --commit-hash <hex> (the hash the owner announced; strongly recommended)
//                       --block-hash <0x…> (offline: trust a hash you looked up yourself)
//
// Method (anyone can re-implement it):
//   listHash   = SHA-256(canonical JSON of entries-public.json)      canonical = keys sorted recursively, no whitespace
//   commitHash = SHA-256(canonical JSON of { contest, listHash, drawBlock, confirmations, winners, prizeTokens,
//                                            token, decimals, chainId })   (all taken from commit.json)
//   seed       = SHA-256(32 bytes commitHash || 32 bytes blockhash(drawBlock))
//   PRNG       = SHA-256(seed || uint64be(counter)) blocks, read as big-endian uint32, rejection sampling
//   shuffle    = Fisher–Yates (i = n-1 … 1, j = below(i+1)) over the sorted lowercase wallet list
//   winners    = first min(winners, n) wallets of the shuffled list
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import {
  HERE, appendEvent, buildPayout, buildPublicList, buildPublicWinners, canonical, commitHashFromCommit, computeSeed, dataDirFor,
  excludedSet, hashOf, isChannelMember, listHashOf, loadConfig, makeRpc, makeTelegram, pickWinners, readJson, writeJsonAtomic, writeStatus,
} from './lib.mjs';

export const DEFAULT_SITE_DIR = path.resolve(HERE, '..', '..', 'site', 'contest');
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

const filesOf = (dataDir) => ({
  entries: path.join(dataDir, 'entries.json'), state: path.join(dataDir, 'state.json'), events: path.join(dataDir, 'events.jsonl'),
  list: path.join(dataDir, 'entries-public.json'), commit: path.join(dataDir, 'commit.json'), winners: path.join(dataDir, 'winners.json'),
});

/** Effective close time (ISO) or null while the contest is still open. */
function closedAtOf(cfg, state, now) {
  if (state.closedAt) return state.closedAt;
  return now() >= Date.parse(cfg.closesAt) ? new Date(Date.parse(cfg.closesAt)).toISOString() : null;
}

/**
 * recheck: after close and before commit, call getChatMember for every entrant. Non-members (and any wallet on the
 * exclusion list) are removed and each removal is logged in events.jsonl. If any check fails after retries, nothing
 * is changed and the recheck must be re-run: an API error never removes (or keeps) someone silently.
 */
export async function runRecheck({ cfg, dataDir, token, fetchImpl = globalThis.fetch, now = Date.now, delayMs = 40, retries = 3, log = console.log }) {
  const f = filesOf(dataDir);
  if (fs.existsSync(f.commit)) throw new Error('already committed: the list is frozen, recheck is no longer possible');
  const state = readJson(f.state, {});
  const closedAt = closedAtOf(cfg, state, now);
  if (!closedAt) throw new Error(`contest is still open until ${cfg.closesAt}; recheck runs after close`);
  if (!token) throw new Error('recheck needs CONTEST_BOT_TOKEN (the bot must be an admin of the channel)');
  const api = makeTelegram(token, fetchImpl);
  const store = readJson(f.entries, { contest: cfg.id, entries: {} });
  const excluded = excludedSet(cfg);
  const removals = [];
  const ids = Object.keys(store.entries).sort((a, b) => Number(a) - Number(b));
  for (const id of ids) {
    const e = store.entries[id];
    if (excluded.has(e.wallet.toLowerCase())) { removals.push({ id, reason: 'excluded wallet' }); continue; }
    let member; let lastErr;
    for (let i = 0; i < retries && member === undefined; i++) {
      try { member = await isChannelMember(api, cfg.channel, e.userId); } catch (x) { lastErr = x; await sleep(delayMs * 10 * (i + 1)); }
    }
    if (member === undefined) throw new Error(`membership check failed for an entrant after ${retries} tries (${lastErr?.message}); nothing changed, run recheck again`);
    if (!member) removals.push({ id, reason: 'not a channel member at close' });
    await sleep(delayMs);
  }
  const at = new Date(now()).toISOString();
  store.removed = store.removed || {};
  for (const r of removals) {
    store.removed[r.id] = { ...store.entries[r.id], removedAt: at, reason: r.reason };
    delete store.entries[r.id];
  }
  writeJsonAtomic(f.entries, store);
  for (const r of removals) appendEvent(f.events, { at, type: 'remove', userId: store.removed[r.id].userId, wallet: store.removed[r.id].wallet, reason: r.reason });
  const kept = Object.keys(store.entries).length;
  appendEvent(f.events, { at, type: 'recheck', checked: ids.length, removed: removals.length, kept });
  writeJsonAtomic(f.state, { ...readJson(f.state, {}), recheckedAt: at });
  log(`rechecked ${ids.length} entrants: removed ${removals.length}, kept ${kept}`);
  return { checked: ids.length, removed: removals.length, kept };
}

/** Average seconds per block over the last `sample` blocks. */
export async function measureBlockTime(rpc, head, sample) {
  const from = Math.max(0, head - sample);
  const [a, b] = await Promise.all([rpc.getBlock(from), rpc.getBlock(head)]);
  if (!a || !b || b.number === a.number) throw new Error('cannot measure block time');
  return (b.timestamp - a.timestamp) / (b.number - a.number);
}

/** commit: freeze the list, choose drawBlock = head + N, bind every parameter into commitHash. */
export async function runCommit({ cfg, dataDir, siteDir = DEFAULT_SITE_DIR, rpc, now = Date.now, force = false, log = console.log }) {
  const f = filesOf(dataDir);
  const existing = fs.existsSync(f.commit) ? readJson(f.commit) : null;
  if (existing && !force) throw new Error('commit.json already exists. A commit is made once. Use --force only if it was never announced and its draw block is still in the future.');
  const state = readJson(f.state, {});
  const closedAt = closedAtOf(cfg, state, now);
  if (!closedAt) throw new Error(`contest is still open until ${cfg.closesAt}; close it first (/close in the bot) or wait`);
  if (!state.recheckedAt || Date.parse(state.recheckedAt) < Date.parse(closedAt)) throw new Error('run `draw.mjs recheck` after close first (membership must be re-checked when entries close)');
  const { entries } = readJson(f.entries, { entries: {} });
  const list = buildPublicList(cfg, entries, closedAt);
  if (!list.count) throw new Error('no entries: nothing to commit');

  const chainId = await rpc.chainId();
  if (chainId !== Number(cfg.chainId)) throw new Error(`RPC is on chain ${chainId}, expected ${cfg.chainId}`);
  const head = await rpc.blockNumber();
  if (existing && head >= existing.drawBlock) throw new Error(`--force refused: the announced draw block ${existing.drawBlock} already exists (head ${head}); re-committing now would be a re-roll`);
  let blockTimeSec = null; let n = cfg.draw.blocks;
  if (!n) {
    blockTimeSec = await measureBlockTime(rpc, head, cfg.draw.sampleBlocks);
    n = Math.ceil(cfg.draw.delaySeconds / blockTimeSec);
  }
  const commitment = {
    contest: cfg.id, listHash: listHashOf(list), drawBlock: head + n, confirmations: Number(cfg.draw.confirmations),
    winners: Number(cfg.winners), prizeTokens: String(cfg.prizeTokens), token: getAddress(cfg.token), decimals: Number(cfg.decimals), chainId,
  };
  const commit = {
    ...commitment, commitHash: hashOf(commitment), entries: list.count, headAtCommit: head,
    blockTimeSec: blockTimeSec == null ? null : Number(blockTimeSec.toFixed(4)),
    estimatedDrawAt: blockTimeSec == null ? null : new Date(now() + n * blockTimeSec * 1000).toISOString(),
    createdAt: new Date(now()).toISOString(),
  };
  for (const dir of [dataDir, siteDir].filter(Boolean)) {
    writeJsonAtomic(path.join(dir, 'entries-public.json'), list);
    writeJsonAtomic(path.join(dir, 'commit.json'), commit);
  }
  appendEvent(f.events, {
    at: commit.createdAt, type: 'commit', commitHash: commit.commitHash, listHash: commit.listHash, drawBlock: commit.drawBlock,
    entries: list.count, ...(existing && { forced: true, replaces: existing.commitHash }),
  });
  writeStatus(siteDir, cfg, { closesAt: closedAt, commitHash: commit.commitHash, drawBlock: commit.drawBlock });
  log(`entries: ${list.count}  listHash: ${commit.listHash}\ncommitHash: ${commit.commitHash}`);
  log(`head ${head}${blockTimeSec ? ` · ${blockTimeSec.toFixed(4)} s/block` : ''} · drawBlock ${commit.drawBlock} (+${n})${commit.estimatedDrawAt ? ` ≈ ${commit.estimatedDrawAt}` : ''}`);
  log('Announce commitHash and drawBlock publicly NOW, before the draw block exists.');
  return { list, commit };
}

/** Pure: everything the draw produces from the public inputs (parameters come from the committed commit.json). */
export function computeDraw(cfg, list, commit, blockHash) {
  const bh = String(blockHash).toLowerCase();
  const seed = computeSeed(commit.commitHash, bh);
  const winners = pickWinners(list.wallets, seed, Number(commit.winners));
  const c = {
    ...cfg, id: commit.contest ?? cfg.id, prizeTokens: commit.prizeTokens, token: commit.token ?? cfg.token,
    decimals: commit.decimals ?? cfg.decimals, chainId: commit.chainId ?? cfg.chainId,
  };
  const info = { commitHash: commit.commitHash, drawBlock: commit.drawBlock, blockHash: bh, seed, entries: list.count, winners };
  const payout = buildPayout(c, info);
  const publicWinners = buildPublicWinners(c, { ...info, manifest: payout.manifest });
  return { seed, winners, payout, publicWinners };
}

/** Integrity of the committed inputs; returns a list of problems (empty = fine). */
export function checkCommit(cfg, list, commit) {
  const problems = [];
  const lh = listHashOf(list);
  if (lh !== commit.listHash) problems.push(`entries-public.json hash ${lh} ≠ listHash ${commit.listHash} (list was changed)`);
  const ch = commitHashFromCommit(commit);
  if (ch !== commit.commitHash) problems.push(`commit.json parameters hash to ${ch} ≠ commitHash ${commit.commitHash} (drawBlock, winners, prize or another bound field was changed)`);
  if (list.contest !== commit.contest || commit.contest !== cfg.id) problems.push(`contest id mismatch (list ${list.contest}, commit ${commit.contest}, config ${cfg.id})`);
  if (list.count !== list.wallets.length) problems.push('entries-public.json count does not match the wallet list');
  if (list.wallets.some((w, i) => i && list.wallets[i - 1] >= w)) problems.push('wallets are not sorted unique');
  if (Number(commit.chainId) !== Number(cfg.chainId)) problems.push(`commit chainId ${commit.chainId} ≠ ${cfg.chainId}`);
  return problems;
}

/** draw: refuses until drawBlock has `confirmations` blocks on top of it. */
export async function runDraw({ cfg, dataDir, siteDir = DEFAULT_SITE_DIR, rpc, log = console.log }) {
  const f = filesOf(dataDir);
  const commit = readJson(f.commit); const list = readJson(f.list);
  const problems = checkCommit(cfg, list, commit);
  if (problems.length) throw new Error(problems.join('; '));
  const chainId = await rpc.chainId();
  if (chainId !== Number(commit.chainId)) throw new Error(`RPC is on chain ${chainId}, commit says ${commit.chainId}`);
  const head = await rpc.blockNumber();
  const need = commit.drawBlock + Number(commit.confirmations);
  if (head < need) throw new Error(`too early: head ${head}, draw block ${commit.drawBlock} needs ${need - head} more block(s) (${commit.confirmations} confirmations)`);
  const block = await rpc.getBlock(commit.drawBlock);
  if (!block?.hash) throw new Error(`RPC returned no block ${commit.drawBlock}`);
  const out = computeDraw(cfg, list, commit, block.hash);
  if (fs.existsSync(f.winners) && readJson(f.winners).manifest !== out.payout.manifest) throw new Error('winners.json exists with a different result; refusing to overwrite');
  writeJsonAtomic(f.winners, out.payout);
  if (siteDir) writeJsonAtomic(path.join(siteDir, 'winners.json'), out.publicWinners);
  const drawnAt = new Date(block.timestamp * 1000).toISOString(); // the draw block's own timestamp
  appendEvent(f.events, { at: new Date().toISOString(), type: 'draw', commitHash: commit.commitHash, drawBlock: commit.drawBlock, blockHash: out.payout.meta.blockHash, manifest: out.payout.manifest });
  writeStatus(siteDir, cfg, { commitHash: commit.commitHash, drawBlock: commit.drawBlock, drawnAt });
  log(`block ${commit.drawBlock} hash ${block.hash}\nseed ${out.seed}`);
  out.winners.forEach((w, i) => log(`  #${i + 1} ${out.payout.recipients[i].address}`));
  log(`manifest ${out.payout.manifest} · total ${out.payout.total} wei`);
  return out;
}

/** Pure verification. Returns { ok, problems, result }. */
export function verifyAll({ cfg, list, commit, blockHash, winners, publicWinners, expectedCommitHash }) {
  const problems = checkCommit(cfg, list, commit);
  if (expectedCommitHash && String(expectedCommitHash).toLowerCase().replace(/^0x/, '') !== commit.commitHash) problems.push(`commitHash ${commit.commitHash} is not the announced ${expectedCommitHash}`);
  const result = computeDraw(cfg, list, commit, blockHash);
  if (winners) {
    const { manifest, ...rest } = winners;
    if (manifest !== hashOf(rest)) problems.push('winners.json manifest does not match its own content');
    if (canonical(winners) !== canonical(result.payout)) problems.push('winners.json differs from the recomputed draw');
  }
  if (publicWinners && canonical(publicWinners) !== canonical(result.publicWinners)) problems.push('site winners.json differs from the recomputed draw');
  return { ok: problems.length === 0, problems, result };
}

export async function runVerify({ cfg, files, rpc, blockHash, expectedCommitHash, log = console.log }) {
  const list = readJson(files.entries); const commit = readJson(files.commit);
  let bh = blockHash;
  if (bh) log('warning: using a block hash given on the command line; check it on a block explorer');
  else {
    const chainId = await rpc.chainId();
    if (chainId !== Number(commit.chainId)) throw new Error(`RPC is on chain ${chainId}, commit says ${commit.chainId}`);
    const block = await rpc.getBlock(commit.drawBlock);
    if (!block) throw new Error(`block ${commit.drawBlock} does not exist yet`);
    bh = block.hash;
  }
  const opt = (f) => (f && fs.existsSync(f) ? readJson(f) : null);
  const v = verifyAll({ cfg, list, commit, blockHash: bh, winners: opt(files.winners), publicWinners: opt(files.public), expectedCommitHash });
  log(`listHash ${commit.listHash}\ncommitHash ${commit.commitHash}  (winners ${commit.winners}, ${commit.prizeTokens} tokens each)\ndrawBlock ${commit.drawBlock} hash ${bh}\nseed ${v.result.seed}`);
  v.result.payout.recipients.forEach((r, i) => log(`  #${i + 1} ${r.address}`));
  for (const p of v.problems) log(`MISMATCH: ${p}`);
  log(v.ok ? 'OK: the draw reproduces exactly.' : 'FAILED');
  return v;
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const nx = argv[i + 1]; if (nx === undefined || nx.startsWith('--')) o[k] = true; else { o[k] = nx; i++; } } else o._.push(a);
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const cfg = loadConfig(args.config ? path.resolve(args.config) : undefined);
  const dataDir = args.dir ? path.resolve(args.dir) : dataDirFor(cfg);
  const siteDir = args.site === 'none' ? null : args.site ? path.resolve(args.site) : DEFAULT_SITE_DIR;
  const rpc = makeRpc(args.rpc || cfg.rpc);
  const main = async () => {
    if (cmd === 'recheck') await runRecheck({ cfg, dataDir, token: process.env.CONTEST_BOT_TOKEN });
    else if (cmd === 'commit') await runCommit({ cfg, dataDir, siteDir, rpc, force: Boolean(args.force) });
    else if (cmd === 'draw') await runDraw({ cfg, dataDir, siteDir, rpc });
    else if (cmd === 'verify') {
      const base = args.dir ? dataDir : siteDir || dataDir;
      const files = {
        entries: path.resolve(args.entries || path.join(base, 'entries-public.json')),
        commit: path.resolve(args.commit || path.join(base, 'commit.json')),
        winners: args.winners ? path.resolve(args.winners) : path.join(dataDir, 'winners.json'),
        public: args.public ? path.resolve(args.public) : siteDir ? path.join(siteDir, 'winners.json') : null,
      };
      const v = await runVerify({ cfg, files, rpc, blockHash: typeof args['block-hash'] === 'string' ? args['block-hash'] : null,
        expectedCommitHash: typeof args['commit-hash'] === 'string' ? args['commit-hash'] : null });
      if (!v.ok) process.exit(1);
    } else { console.error('usage: node contest/draw.mjs <recheck|commit|draw|verify> [options]'); process.exit(2); }
  };
  main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
