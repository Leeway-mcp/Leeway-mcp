// Compute one rewards epoch from public chain data.
//
//   node rewards/compute.mjs --epoch 1                      live, reads config.rpc, caches under rewards/cache/
//   node rewards/compute.mjs --epoch 1 --offline-fixture f  synthetic chain from a fixture file, no network
//   options: --config path  --out dir  --cache dir  --rpc url  --prev-manifest <64hex>
//            --code-from <rewards.json>   reuse that file's contract classification (meta.codeCheck)
//            --export-site [--site-dir dir] [--generated-at ISO]
//
// Output: <out>/epoch-<id>/rewards.json + rewards.csv. Byte-identical for anyone who runs it.
import fs from 'node:fs';
import path from 'node:path';
import {
  HERE, GENESIS, isMain, loadConfig, normalizeConfig, findEpoch, isoToSec, toUnits, lc, checksum, byAddr,
  balanceSeconds, allocate, withManifest, manifestOf, stableJson, writeFileAtomic, canonical, sha256, parseArgs,
  validatePayout, fmtUnits, requireTreasury,
} from './lib.mjs';
import { createIndexer, httpRpc, DEFAULT_CACHE, isPrunedStateError } from './indexer.mjs';
import { fixtureRpc } from './fixture.mjs';

export const DEFAULT_OUT = path.join(HERE, 'out');
export const DEFAULT_SITE = path.join(HERE, '..', '..', 'site', 'rewards');
export const ENGINE = { name: 'leeway-community/rewards', schema: 1 };

export const epochDir = (outDir, id) => path.join(outDir, `epoch-${id}`);
export const readPayout = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Previous epoch's manifest, read from <out>/epoch-<prevId>/rewards.json (verified), or GENESIS. */
export function resolvePrevManifest(outDir, prev) {
  if (!prev) return GENESIS;
  const f = path.join(epochDir(outDir, prev.id), 'rewards.json');
  if (!fs.existsSync(f)) throw new Error(`previous epoch file not found: ${f} (compute epoch ${prev.id} first, or pass --prev-manifest)`);
  const doc = readPayout(f);
  if (manifestOf(doc) !== doc.manifest) throw new Error(`previous epoch file ${f} fails its own manifest check`);
  return doc.manifest;
}

/**
 * Pure-ish core: given an indexer (live or fixture) compute the payout document for an epoch.
 * @returns {Promise<object>} the payout document including manifest
 */
export async function computeEpoch({ config, epochId, ix, prevManifest, codeOracle = null, log = () => {} }) {
  const { epoch, prev } = findEpoch(config, epochId);
  const start = isoToSec(epoch.start); const end = isoToSec(epoch.end);
  const duration = BigInt(end - start);
  const pool = toUnits(epoch.poolTokens, config.decimals);
  if (pool <= 0n) throw new Error(`epoch ${epoch.id}: pool must be positive`);

  const cid = await ix.chainId();
  if (cid !== config.chainId) throw new Error(`RPC chainId ${cid} != config chainId ${config.chainId}`);

  // Boundary blocks. endBlock = last block with timestamp < end; must be at or below the safe head.
  const safe = await ix.safeHead();
  const firstAtEnd = await ix.blockAtOrAfter(end, config.deployBlock, safe);
  if (firstAtEnd === null) throw new Error(`epoch ${epoch.id} has not ended yet at the confirmed head (block ${safe}); wait until ${epoch.end} + confirmations`);
  const endBlock = firstAtEnd - 1;
  const startBlock = await ix.blockAtOrAfter(start, config.deployBlock, firstAtEnd);
  log(`epoch ${epoch.id}: ${epoch.start} .. ${epoch.end}  blocks ${startBlock} .. ${endBlock}`);

  if (ix.indexedTo() < endBlock) await ix.syncLogs(endBlock);
  if (ix.indexedTo() < endBlock) throw new Error(`indexer stopped at ${ix.indexedTo()} < end block ${endBlock}`);
  const logs = ix.logs().filter((l) => l.block <= endBlock);
  await ix.ensureTimestamps(logs.map((l) => l.block));

  const { seconds, balancesAtEnd } = balanceSeconds(logs, (n) => ix.blockTimeSync(n), start, end);

  // Exclusions
  const treasury = requireTreasury(config);
  const staticEx = new Map((config.exclude || []).map((x) => [lc(x.address), x.reason || 'excluded by config']));
  if (!staticEx.has(treasury)) staticEx.set(treasury, 'treasury (config.treasury)');
  const allow = new Set((config.includeContracts || []).map((a) => lc(typeof a === 'string' ? a : a.address)));
  const excluded = new Map();
  const candidates = [];
  for (const a of [...seconds.keys()].sort(byAddr)) {
    if (staticEx.has(a)) excluded.set(a, staticEx.get(a)); else candidates.push(a);
  }
  let kinds = new Map();
  let codeBlock = null;
  if (config.excludeContracts) {
    ({ kinds, block: codeBlock } = await classify({ ix, candidates, endBlock, codeOracle, log }));
    for (const a of candidates) {
      const k = kinds.get(a);
      const isContract = k === 'contract' || (k === 'delegated' && config.treatDelegatedAsContract === true);
      if (isContract && !allow.has(a)) excluded.set(a, `smart contract at block ${codeBlock} (not in includeContracts)`);
    }
  }

  const minTwab = toUnits(config.minTwabTokens, config.decimals);
  const weights = new Map(); const belowMin = [];
  for (const a of candidates) {
    if (excluded.has(a)) continue;
    const s = seconds.get(a); const twab = s / duration;
    if (twab < minTwab || s === 0n) belowMin.push(a); else weights.set(a, s);
  }
  if (!weights.size) throw new Error(`epoch ${epoch.id}: no eligible holders`);

  const { amounts, capped, cap, infeasible, rounds } = allocate(weights, pool, config.maxShareBps);

  const twabOf = (a) => (seconds.get(a) || 0n) / duration;
  const recipients = [...amounts].filter(([, v]) => v > 0n).sort((x, y) => byAddr(x[0], y[0])).map(([a, v]) => ({
    address: checksum(a), amount: v.toString(), twab: twabOf(a).toString(), shareBps: Number((v * 10000n) / pool),
    ...(capped.has(a) && { capped: true }),
  }));
  const total = recipients.reduce((s, r) => s + BigInt(r.amount), 0n);
  if (total !== pool) throw new Error(`internal: recipients sum ${total} != pool ${pool}`);

  const logsDigest = sha256(canonical(logs.map((l) => [l.block, l.logIndex, l.tx, l.from, l.to, l.value.toString()])));
  const doc = {
    kind: 'rewards', id: String(epoch.id), token: checksum(config.token), chainId: config.chainId, decimals: config.decimals,
    total: pool.toString(), recipients,
    meta: {
      engine: ENGINE,
      epoch: {
        id: String(epoch.id), prevId: prev ? String(prev.id) : null, start: epoch.start, end: epoch.end,
        startTimestamp: start, endTimestamp: end, durationSeconds: Number(duration), startBlock, endBlock,
      },
      params: {
        poolTokens: String(epoch.poolTokens), pool: pool.toString(), minTwabTokens: String(config.minTwabTokens), minTwab: minTwab.toString(),
        maxShareBps: config.maxShareBps, cap: cap.toString(), capInfeasible: infeasible, capRounds: rounds,
        excludeContracts: !!config.excludeContracts, treatDelegatedAsContract: config.treatDelegatedAsContract === true,
        includeContracts: [...allow].sort(byAddr), deployBlock: config.deployBlock, treasury: checksum(treasury),
      },
      codeCheck: config.excludeContracts ? {
        block: codeBlock, endBlock,
        kinds: Object.fromEntries(candidates.filter((a) => kinds.get(a) && kinds.get(a) !== 'eoa').map((a) => [a, kinds.get(a)])),
      } : null,
      source: { transfers: logs.length, logsDigest, fromBlock: config.deployBlock, toBlock: endBlock },
      counts: { holders: seconds.size, eligible: weights.size, recipients: recipients.length, excluded: excluded.size, belowMin: belowMin.length, capped: capped.size },
      excluded: [...excluded].sort((x, y) => byAddr(x[0], y[0])).map(([a, reason]) => ({ address: checksum(a), reason, twab: twabOf(a).toString() })),
      belowMin: belowMin.map((a) => ({ address: checksum(a), twab: twabOf(a).toString() })),
      twab: Object.fromEntries([...seconds.keys()].sort(byAddr).map((a) => [a, twabOf(a).toString()])),
      balancesAtEnd: Object.fromEntries([...balancesAtEnd].filter(([, v]) => v > 0n).sort((x, y) => byAddr(x[0], y[0])).map(([a, v]) => [a, v.toString()])),
    },
    prevManifest: prevManifest ?? GENESIS,
  };
  return withManifest(doc);
}

/**
 * Contract/EOA classification of candidates. Ideally at endBlock. The public Robinhood RPC keeps only
 * ~10 minutes of state, so if it has pruned endBlock we fall back to the confirmed head and record the
 * block actually used in meta.codeCheck. A verifier re-running later passes the published
 * meta.codeCheck as `codeOracle` so the classification (and therefore the bytes) match; anyone with
 * an archive RPC can check that classification independently.
 */
async function classify({ ix, candidates, endBlock, codeOracle, log }) {
  if (codeOracle) {
    if (!(Number(codeOracle.block) >= endBlock)) throw new Error(`codeCheck.block ${codeOracle.block} is before the end block ${endBlock}`);
    const kinds = new Map(candidates.map((a) => [a, codeOracle.kinds?.[a] || 'eoa']));
    return { kinds, block: codeOracle.block };
  }
  try {
    return { kinds: await ix.codeKinds(candidates, endBlock), block: endBlock };
  } catch (e) {
    if (!isPrunedStateError(e)) throw e;
    const block = await ix.safeHead();
    log(`  RPC has pruned state at end block ${endBlock}; classifying contracts at confirmed head ${block} instead (use an archive --rpc to check at the end block)`);
    return { kinds: await ix.codeKinds(candidates, block), block };
  }
}

export const toCsv = (doc) => ['address,twab,shareBps,amount', ...doc.recipients.map((r) => `${r.address},${r.twab},${r.shareBps},${r.amount}`)].join('\n') + '\n';

export function writeOutputs(doc, outDir) {
  const dir = epochDir(outDir, doc.id);
  const errs = validatePayout(doc);
  if (errs.length) throw new Error(`refusing to write an invalid payout file: ${errs.join('; ')}`);
  writeFileAtomic(path.join(dir, 'rewards.json'), stableJson(doc));
  writeFileAtomic(path.join(dir, 'rewards.csv'), toCsv(doc));
  return dir;
}

/** Slim, site-friendly shape. Not covered by the manifest (it carries generatedAt). */
export function siteExport(doc, { generatedAt = new Date().toISOString() } = {}) {
  return {
    id: doc.id, window: { start: doc.meta.epoch.start, end: doc.meta.epoch.end }, pool: doc.meta.params.pool, total: doc.total,
    manifest: doc.manifest, prevManifest: doc.prevManifest,
    holders: Object.fromEntries(doc.recipients.map((r) => [lc(r.address), { amount: r.amount, twab: r.twab, shareBps: r.shareBps }])),
    excludedCount: doc.meta.counts.excluded, holderCount: doc.recipients.length, generatedAt,
  };
}
export function writeSite(doc, siteDir, { generatedAt, config } = {}) {
  const slim = siteExport(doc, { generatedAt });
  writeFileAtomic(path.join(siteDir, `epoch-${doc.id}.json`), stableJson(slim));
  rebuildSiteIndex(siteDir, config);
  return slim;
}

/**
 * Rebuild site/rewards/index.json from every epoch-<id>.json present, ordered by config.epochs
 * (ids not in config go last, numeric-aware). latest.json is the highest epoch, so exporting an
 * older epoch again never moves "latest" backwards.
 */
export function rebuildSiteIndex(siteDir, config) {
  const order = new Map((config?.epochs || []).map((e, i) => [String(e.id), i]));
  const eps = fs.readdirSync(siteDir).map((f) => /^epoch-(.+)\.json$/.exec(f)).filter(Boolean)
    .map((m) => ({ file: m[0], data: JSON.parse(fs.readFileSync(path.join(siteDir, m[0]), 'utf8')) }))
    .sort((a, b) => (order.get(a.data.id) ?? Infinity) - (order.get(b.data.id) ?? Infinity)
      || String(a.data.id).localeCompare(String(b.data.id), 'en', { numeric: true }));
  const index = { epochs: eps.map(({ file, data }) => ({ id: data.id, window: data.window, pool: data.pool, holderCount: data.holderCount, manifest: data.manifest, file })) };
  writeFileAtomic(path.join(siteDir, 'index.json'), stableJson(index));
  if (eps.length) writeFileAtomic(path.join(siteDir, 'latest.json'), stableJson(eps.at(-1).data));
  return index;
}

/** Build an indexer for the CLI: live RPC with disk cache, or the offline fixture. */
export function makeSource({ configPath, fixturePath, rpcUrl, cacheDir, log }) {
  let config = loadConfig(configPath);
  if (fixturePath) {
    const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    config = normalizeConfig({ ...config, confirmations: 0, ...(fx.config || {}) });
    return { config, ix: createIndexer({ rpc: fixtureRpc(fx, { token: config.token }), config, cacheDir: null, log }) };
  }
  return { config, ix: createIndexer({ rpc: httpRpc(rpcUrl || config.rpc), config, cacheDir: cacheDir || DEFAULT_CACHE, log }) };
}

export async function runCompute(args, log = (m) => console.error(m)) {
  if (!args.epoch) throw new Error('usage: node rewards/compute.mjs --epoch <id> [--offline-fixture file] [--export-site]');
  const outDir = args.out ? path.resolve(args.out) : DEFAULT_OUT;
  const { config, ix } = makeSource({ configPath: args.config, fixturePath: args['offline-fixture'], rpcUrl: args.rpc, cacheDir: args.cache, log });
  const { prev } = findEpoch(config, args.epoch);
  const prevManifest = args['prev-manifest'] || resolvePrevManifest(outDir, prev);
  if (!/^[0-9a-f]{64}$/.test(prevManifest)) throw new Error('--prev-manifest must be 64 lowercase hex chars');
  const codeOracle = args['code-from'] ? readPayout(path.resolve(args['code-from'])).meta?.codeCheck : null;
  const doc = await computeEpoch({ config, epochId: args.epoch, ix, prevManifest, codeOracle, log });
  const dir = writeOutputs(doc, outDir);
  let site = null;
  if (args['export-site']) site = writeSite(doc, args['site-dir'] ? path.resolve(args['site-dir']) : DEFAULT_SITE, { generatedAt: args['generated-at'], config });
  return { doc, dir, site };
}

if (isMain(import.meta.url)) {
  try {
    const { doc, dir, site } = await runCompute(parseArgs(process.argv.slice(2)));
    console.log(`epoch ${doc.id}: ${doc.recipients.length} recipients, total ${fmtUnits(BigInt(doc.total), doc.decimals)} (${doc.total} wei)`);
    console.log(`excluded ${doc.meta.counts.excluded}, below min ${doc.meta.counts.belowMin}, capped ${doc.meta.counts.capped}`);
    console.log(`manifest ${doc.manifest}\nprev     ${doc.prevManifest}\nwrote    ${dir}${site ? '\nsite export written' : ''}`);
  } catch (e) { console.error(`✕ ${e.message}`); process.exit(1); }
}
