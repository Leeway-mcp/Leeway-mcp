// Verify a payout file (rewards or contest) without trusting whoever produced it.
//
//   node rewards/verify.mjs out/epoch-2/rewards.json
//   node rewards/verify.mjs out/epoch-2/rewards.json --recompute [--config path] [--rpc url] [--offline-fixture f]
//
// Checks: schema, manifest = sha256(canonical JSON without "manifest"), recipients sum == total,
// and the hash chain: prevManifest equals the manifest of ../epoch-<prevId>/rewards.json, back to
// 64 zeros. With --recompute it re-runs compute from chain data into a temp dir and diffs the bytes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GENESIS, manifestOf, validatePayout, parseArgs, isMain, stableJson, lc } from './lib.mjs';
import { isPrunedStateError } from './indexer.mjs';
import { computeEpoch, makeSource } from './compute.mjs';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

export function verifyChain(file, { maxDepth = 10_000 } = {}) {
  const checks = [];
  let cur = read(file); let curFile = file;
  for (let depth = 0; depth < maxDepth; depth++) {
    const prevId = cur.meta?.epoch?.prevId;
    if (prevId === null || prevId === undefined) {
      if (cur.kind === 'rewards' && cur.meta?.epoch && cur.prevManifest !== GENESIS) {
        checks.push({ name: `epoch ${cur.id} is the first epoch so prevManifest must be 64 zeros`, ok: false, detail: cur.prevManifest });
      } else checks.push({ name: `chain reaches genesis at ${cur.kind} ${cur.id}`, ok: true, detail: cur.prevManifest === GENESIS ? 'prevManifest = 0x00…' : `prevManifest ${cur.prevManifest.slice(0, 12)}… (no prevId; not walked)` });
      return checks;
    }
    const prevFile = path.join(path.dirname(curFile), '..', `epoch-${prevId}`, 'rewards.json');
    if (!fs.existsSync(prevFile)) {
      checks.push({ name: `previous epoch ${prevId} file present locally`, ok: null, detail: `not found at ${prevFile}; chain not walked further` });
      return checks;
    }
    const prev = read(prevFile);
    const selfOk = manifestOf(prev) === prev.manifest;
    checks.push({ name: `epoch ${prevId} manifest intact`, ok: selfOk, detail: prev.manifest });
    checks.push({ name: `epoch ${cur.id}.prevManifest == epoch ${prevId}.manifest`, ok: cur.prevManifest === prev.manifest, detail: `${cur.prevManifest.slice(0, 12)}… vs ${prev.manifest.slice(0, 12)}…` });
    if (!selfOk || cur.prevManifest !== prev.manifest) return checks;
    cur = prev; curFile = prevFile;
  }
  checks.push({ name: 'chain depth limit', ok: false });
  return checks;
}

/**
 * Independent re-check of meta.codeCheck (the recompute reuses it, so it must not be trusted blindly).
 * - codeCheck.block must be >= the epoch end block;
 * - at the current confirmed head: every address marked "contract" must still have code, and every
 *   other candidate must have no code (or only an EIP-7702 0xef0100 delegation);
 * - if the RPC still has state at codeCheck.block, the classification there must match exactly.
 */
export async function recheckCode({ doc, config, ix }) {
  const out = [];
  const cc = doc.meta.codeCheck; const endBlock = doc.meta.epoch?.endBlock;
  out.push({ name: 'codeCheck.block is at or after the epoch end block', ok: Number(cc.block) >= Number(endBlock), detail: `codeCheck.block ${cc.block}, end block ${endBlock}` });
  const staticEx = new Set((config.exclude || []).map((x) => lc(x.address)));
  if (config.treasury) staticEx.add(lc(config.treasury));
  const candidates = Object.keys(doc.meta.twab || {}).map(lc).filter((a) => !staticEx.has(a)).sort();
  const marked = (a) => cc.kinds?.[a] || 'eoa';
  const head = await ix.safeHead();
  const now = await ix.codeKinds(candidates, head);
  const bad = [];
  for (const a of candidates) {
    const k = now.get(a);
    if (marked(a) === 'contract' && k !== 'contract') bad.push(`${a} is marked contract but has no contract code at block ${head}`);
    if (marked(a) !== 'contract' && k === 'contract') bad.push(`${a} has contract code at block ${head} but the file treats it as a wallet: deployed after end block? needs archive RPC`);
  }
  out.push({ name: `contract classification consistent with code at confirmed head (${candidates.length} candidates)`, ok: bad.length === 0, detail: bad.slice(0, 5).join('; ') });
  try {
    const then = await ix.codeKinds(candidates, Number(cc.block));
    const diff = candidates.filter((a) => then.get(a) !== marked(a));
    out.push({ name: `contract classification matches code at codeCheck.block ${cc.block}`, ok: diff.length === 0, detail: diff.slice(0, 5).map((a) => `${a}: file ${marked(a)}, chain ${then.get(a)}`).join('; ') });
  } catch (e) {
    if (!isPrunedStateError(e)) throw e;
    out.push({ name: `contract classification at codeCheck.block ${cc.block}`, ok: null, detail: 'state pruned by this RPC; use an archive RPC for an exact check' });
  }
  return out;
}

export async function verifyFile(file, { recompute = false, configPath, rpcUrl, fixturePath, cacheDir, log = () => {} } = {}) {
  const checks = [];
  let doc;
  try { doc = read(file); } catch (e) { return { ok: false, checks: [{ name: 'file parses as JSON', ok: false, detail: e.message }] }; }
  const schemaErrs = validatePayout(doc);
  checks.push({ name: 'schema valid and recipients sum to total', ok: schemaErrs.length === 0, detail: schemaErrs.join('; ') || `${doc.recipients.length} recipients, total ${doc.total}` });
  const m = manifestOf(doc);
  checks.push({ name: 'manifest matches content', ok: m === doc.manifest, detail: m === doc.manifest ? m : `computed ${m} but file says ${doc.manifest}` });
  checks.push(...verifyChain(file));

  if (recompute) {
    if (doc.kind !== 'rewards') checks.push({ name: 'recompute', ok: null, detail: 'only rewards files can be recomputed here' });
    else {
      try {
        const { config, ix } = makeSource({ configPath, fixturePath, rpcUrl, cacheDir, log });
        const again = await computeEpoch({ config, epochId: doc.id, ix, prevManifest: doc.prevManifest, codeOracle: doc.meta?.codeCheck || null, log });
        const same = stableJson(again) === stableJson(doc);
        let detail = same ? `byte-identical, manifest ${again.manifest}` : `recomputed manifest ${again.manifest} differs`;
        if (!same) {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verify-'));
          const f = path.join(tmp, 'recomputed.json'); fs.writeFileSync(f, stableJson(again));
          const mine = new Map(again.recipients.map((r) => [r.address, r.amount]));
          const theirs = new Map(doc.recipients.map((r) => [r.address, r.amount]));
          const diffs = [...new Set([...mine.keys(), ...theirs.keys()])].filter((a) => mine.get(a) !== theirs.get(a)).slice(0, 10)
            .map((a) => `${a}: file ${theirs.get(a) ?? '-'} vs recomputed ${mine.get(a) ?? '-'}`);
          detail += `; recomputed copy at ${f}${diffs.length ? '; ' + diffs.join('; ') : '; amounts equal, meta differs'}`;
        }
        checks.push({ name: 'recompute from chain data matches', ok: same, detail });
        if (doc.meta?.codeCheck) checks.push(...await recheckCode({ doc, config, ix }));
      } catch (e) { checks.push({ name: 'recompute from chain data matches', ok: false, detail: e.message }); }
    }
  }
  return { ok: checks.every((c) => c.ok !== false), checks, doc };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const file = args._[0];
  if (!file) { console.error('usage: node rewards/verify.mjs <rewards.json> [--recompute] [--config f] [--rpc url] [--offline-fixture f]'); process.exit(2); }
  const r = await verifyFile(path.resolve(file), {
    recompute: !!args.recompute, configPath: args.config, rpcUrl: args.rpc, fixturePath: args['offline-fixture'], cacheDir: args.cache,
    log: (s) => console.error(s),
  });
  for (const c of r.checks) console.log(`${c.ok === true ? '✓' : c.ok === false ? '✕' : '–'} ${c.name}${c.detail ? `  · ${c.detail}` : ''}`);
  console.log(r.ok ? 'OK' : 'FAILED');
  process.exit(r.ok ? 0 : 1);
}
