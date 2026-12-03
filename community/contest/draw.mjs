#!/usr/bin/env node
// Provably fair draw for the Leeway contest. Read-only on chain: it never sends a transaction.
//
//   node contest/draw.mjs commit   after close: freeze the public list, hash it, pick a future draw block
//   node contest/draw.mjs draw     once the draw block exists (+ confirmations): pick winners
//   node contest/draw.mjs verify   anyone: recompute everything from public files + the RPC
//
// Options: --config <file> --dir <data dir> --site <site/contest dir> --rpc <url> --force
//          verify only: --entries <file> --commit <file> --winners <payout file> --public <site winners file>
//                       --block-hash <0x…> (offline: trust a hash you looked up yourself)
//
// Method (anyone can re-implement it):
//   commitHash = SHA-256(canonical JSON of entries-public.json)      canonical = keys sorted, no whitespace
//   seed       = SHA-256(32 bytes commitHash || 32 bytes blockhash(drawBlock))
//   PRNG       = SHA-256(seed || uint64be(counter)) blocks, read as big-endian uint32, rejection sampling
//   shuffle    = Fisher–Yates (i = n-1 … 1, j = below(i+1)) over the sorted lowercase wallet list
//   winners    = first min(winners, n) wallets of the shuffled list
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HERE, buildPayout, buildPublicList, buildPublicWinners, canonical, commitHashOf, computeSeed, dataDirFor, hashOf,
  loadConfig, makeRpc, pickWinners, readJson, writeJsonAtomic,
} from './lib.mjs';

export const DEFAULT_SITE_DIR = path.resolve(HERE, '..', '..', 'site', 'contest');

/** Average seconds per block over the last `sample` blocks. */
export async function measureBlockTime(rpc, head, sample) {
  const from = Math.max(0, head - sample);
  const [a, b] = await Promise.all([rpc.getBlock(from), rpc.getBlock(head)]);
  if (!a || !b || b.number === a.number) throw new Error('cannot measure block time');
  return (b.timestamp - a.timestamp) / (b.number - a.number);
}

/** commit: freeze the list, hash it and choose drawBlock = head + N (N ≈ delaySeconds of future blocks). */
export async function runCommit({ cfg, dataDir, siteDir = DEFAULT_SITE_DIR, rpc, now = Date.now, force = false, log = console.log }) {
  const commitFile = path.join(dataDir, 'commit.json');
  if (fs.existsSync(commitFile) && !force) throw new Error('commit.json already exists. A commit is made once (re-committing would let anyone re-roll). Use --force only if it was never announced.');
  const state = readJson(path.join(dataDir, 'state.json'), {});
  const closedAt = state.closedAt || (now() >= Date.parse(cfg.closesAt) ? new Date(Date.parse(cfg.closesAt)).toISOString() : null);
  if (!closedAt) throw new Error(`contest is still open until ${cfg.closesAt}; close it first (/close in the bot) or wait`);
  const { entries } = readJson(path.join(dataDir, 'entries.json'), { entries: {} });
  const list = buildPublicList(cfg, entries, closedAt);
  if (!list.count) throw new Error('no entries: nothing to commit');
  const commitHash = commitHashOf(list);

  const chainId = await rpc.chainId();
  if (chainId !== Number(cfg.chainId)) throw new Error(`RPC is on chain ${chainId}, expected ${cfg.chainId}`);
  const head = await rpc.blockNumber();
  let blockTimeSec = null; let n = cfg.draw.blocks;
  if (!n) {
    blockTimeSec = await measureBlockTime(rpc, head, cfg.draw.sampleBlocks);
    n = Math.ceil(cfg.draw.delaySeconds / blockTimeSec);
  }
  const createdAt = new Date(now()).toISOString();
  const commit = {
    id: cfg.id, commitHash, entries: list.count, winners: Number(cfg.winners), prizeTokens: String(cfg.prizeTokens),
    chainId, headAtCommit: head, drawBlock: head + n, confirmations: Number(cfg.draw.confirmations),
    blockTimeSec: blockTimeSec == null ? null : Number(blockTimeSec.toFixed(4)),
    estimatedDrawAt: blockTimeSec == null ? null : new Date(now() + n * blockTimeSec * 1000).toISOString(),
    createdAt,
  };
  for (const dir of [dataDir, siteDir].filter(Boolean)) {
    writeJsonAtomic(path.join(dir, 'entries-public.json'), list);
    writeJsonAtomic(path.join(dir, 'commit.json'), commit);
  }
  log(`entries: ${list.count}  commitHash: ${commitHash}`);
  log(`head ${head}${blockTimeSec ? ` · ${blockTimeSec.toFixed(4)} s/block` : ''} · drawBlock ${commit.drawBlock} (+${n})${commit.estimatedDrawAt ? ` ≈ ${commit.estimatedDrawAt}` : ''}`);
  log('Announce commitHash and drawBlock publicly NOW, before the draw block exists.');
  return { list, commit };
}

/** Pure: everything the draw produces from the public inputs. */
export function computeDraw(cfg, list, commit, blockHash) {
  const bh = String(blockHash).toLowerCase();
  const seed = computeSeed(commit.commitHash, bh);
  const winners = pickWinners(list.wallets, seed, Number(commit.winners ?? cfg.winners));
  const c = { ...cfg, prizeTokens: commit.prizeTokens ?? cfg.prizeTokens };
  const info = { commitHash: commit.commitHash, drawBlock: commit.drawBlock, blockHash: bh, seed, entries: list.count, winners };
  const payout = buildPayout(c, info);
  const publicWinners = buildPublicWinners(c, { ...info, manifest: payout.manifest });
  return { seed, winners, payout, publicWinners };
}

/** draw: refuses until drawBlock has `confirmations` blocks on top of it. */
export async function runDraw({ cfg, dataDir, siteDir = DEFAULT_SITE_DIR, rpc, log = console.log }) {
  const commit = readJson(path.join(dataDir, 'commit.json'));
  const list = readJson(path.join(dataDir, 'entries-public.json'));
  if (commitHashOf(list) !== commit.commitHash) throw new Error('entries-public.json does not match commit.json (commitHash differs)');
  const chainId = await rpc.chainId();
  if (chainId !== Number(commit.chainId)) throw new Error(`RPC is on chain ${chainId}, commit says ${commit.chainId}`);
  const head = await rpc.blockNumber();
  const need = commit.drawBlock + Number(commit.confirmations ?? cfg.draw.confirmations);
  if (head < need) throw new Error(`too early: head ${head}, draw block ${commit.drawBlock} needs ${need - head} more block(s) (${commit.confirmations} confirmations)`);
  const block = await rpc.getBlock(commit.drawBlock);
  if (!block?.hash) throw new Error(`RPC returned no block ${commit.drawBlock}`);
  const out = computeDraw(cfg, list, commit, block.hash);
  const winnersFile = path.join(dataDir, 'winners.json');
  if (fs.existsSync(winnersFile) && readJson(winnersFile).manifest !== out.payout.manifest) throw new Error('winners.json exists with a different result; refusing to overwrite');
  writeJsonAtomic(winnersFile, out.payout);
  if (siteDir) writeJsonAtomic(path.join(siteDir, 'winners.json'), out.publicWinners);
  log(`block ${commit.drawBlock} hash ${block.hash}\nseed ${out.seed}`);
  out.winners.forEach((w, i) => log(`  #${i + 1} ${out.payout.recipients[i].address}`));
  log(`manifest ${out.payout.manifest} · total ${out.payout.total} wei`);
  return out;
}

/** Pure verification. Returns { ok, problems, result }. */
export function verifyAll({ cfg, list, commit, blockHash, winners, publicWinners }) {
  const problems = [];
  const h = commitHashOf(list);
  if (h !== commit.commitHash) problems.push(`entries-public.json hash ${h} ≠ commitHash ${commit.commitHash} (list was changed)`);
  if (list.count !== list.wallets.length) problems.push('entries-public.json count does not match the wallet list');
  if (new Set(list.wallets).size !== list.wallets.length || list.wallets.some((w, i) => i && list.wallets[i - 1] >= w)) problems.push('wallets are not sorted unique');
  if (Number(commit.chainId) !== Number(cfg.chainId)) problems.push(`commit chainId ${commit.chainId} ≠ ${cfg.chainId}`);
  const result = computeDraw(cfg, list, commit, blockHash);
  if (winners) {
    const { manifest, ...rest } = winners;
    if (manifest !== hashOf(rest)) problems.push('winners.json manifest does not match its own content');
    if (canonical(winners) !== canonical(result.payout)) problems.push('winners.json differs from the recomputed draw');
  }
  if (publicWinners && canonical(publicWinners) !== canonical(result.publicWinners)) problems.push('site winners.json differs from the recomputed draw');
  return { ok: problems.length === 0, problems, result };
}

export async function runVerify({ cfg, files, rpc, blockHash, log = console.log }) {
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
  const v = verifyAll({ cfg, list, commit, blockHash: bh, winners: opt(files.winners), publicWinners: opt(files.public) });
  log(`commitHash ${commit.commitHash}\ndrawBlock ${commit.drawBlock} hash ${bh}\nseed ${v.result.seed}`);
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
    if (cmd === 'commit') await runCommit({ cfg, dataDir, siteDir, rpc, force: Boolean(args.force) });
    else if (cmd === 'draw') await runDraw({ cfg, dataDir, siteDir, rpc });
    else if (cmd === 'verify') {
      const base = args.dir ? dataDir : siteDir || dataDir;
      const files = {
        entries: path.resolve(args.entries || path.join(base, 'entries-public.json')),
        commit: path.resolve(args.commit || path.join(base, 'commit.json')),
        winners: args.winners ? path.resolve(args.winners) : path.join(dataDir, 'winners.json'),
        public: args.public ? path.resolve(args.public) : siteDir ? path.join(siteDir, 'winners.json') : null,
      };
      const v = await runVerify({ cfg, files, rpc, blockHash: typeof args['block-hash'] === 'string' ? args['block-hash'] : null });
      if (!v.ok) process.exit(1);
    } else { console.error('usage: node contest/draw.mjs <commit|draw|verify> [options]'); process.exit(2); }
  };
  main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
