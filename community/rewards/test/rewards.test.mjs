// Holder rewards engine test. Offline synthetic chain first, then a LIVE read-only check against the
// real token that skips cleanly when the network is unavailable (or LEEWAY_SKIP_LIVE=1).
// All temp files live in an OS temp dir; nothing in the repo is written except rewards/cache/ (gitignored).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  GENESIS, ZERO, canonical, manifestOf, stableJson, loadConfig, normalizeConfig, balanceSeconds, solveCaps,
  largestRemainder, allocate, replayBalances, validatePayout, fmtUnits, HERE, lc, checksum,
} from '../lib.mjs';
import { createIndexer, httpRpc, DEFAULT_CACHE } from '../indexer.mjs';
import { fixtureRpc } from '../fixture.mjs';
import { computeEpoch, runCompute, toCsv } from '../compute.mjs';
import { verifyFile } from '../verify.mjs';
import { runPay as runPayRaw, readJournal, journalPath, loadKey } from '../pay.mjs';
// The runner refuses holder epoch files (kind "rewards"); these tests reuse old epoch fixtures to exercise the journal,
// lock and recovery code, so they pass the API-only test switch. The refusal itself is checked below.
const runPay = (o) => runPayRaw({ retiredKindForTests: true, ...o });

let failed = 0;
const check = (name, cond, extra = '', onlyOnFail = false) => { if (onlyOnFail && cond) extra = ''; console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throwsLike = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rewards-'));
const E18 = 10n ** 18n;
const tok = (n) => BigInt(n) * E18;

/* ---------- synthetic chain ---------- */
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const A = addr(0xa1), B = addr(0xb1), C = addr(0xc1), D = addr(0xd1), E = addr(0xe1), F = addr(0xf1);
const G = addr(0x61), H = addr(0x71), X = addr(0x81), W = addr(0x91), M = addr(0x51), TEAM = addr(0x7ea);
const CURVE = addr(0xc0ffee); const TREAS = addr(0x7777); const DEAD = '0x000000000000000000000000000000000000dead';
const TOKEN = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
const GENESIS_TIME = 1_800_000_000; // block n has timestamp GENESIS_TIME + n
const iso = (block) => new Date((GENESIS_TIME + block) * 1000).toISOString().replace('.000Z', 'Z');

let li = 0;
const tx = (block, from, to, tokens, wei = 0n) => ({ block, logIndex: li++, from, to, value: (tok(tokens) + wei).toString() });
const logs = [
  tx(1, ZERO, CURVE, 1_000_000),                 // mint from zero to the curve
  tx(10, CURVE, A, 1000), tx(10, CURVE, B, 1000), tx(10, CURVE, F, 1000), tx(10, CURVE, G, 1000),
  tx(10, CURVE, H, 1000), tx(10, CURVE, X, 300), tx(10, CURVE, TEAM, 1000), tx(10, CURVE, DEAD, 1000),
  tx(10, CURVE, W, 50_000), tx(10, CURVE, TREAS, 5000),
  tx(3000, X, ZERO, 300),                        // burn mid-epoch
  tx(5000, ZERO, M, 400),                        // fresh mint mid-epoch
  tx(6000, B, D, 500),                           // B sells half to D mid-epoch
  tx(6000, CURVE, C, 2000),                      // C buys mid-epoch
  tx(10999, CURVE, E, 1000),                     // E buys 1 second before the end
  tx(15000, A, CURVE, 1000),                     // epoch 2: A sells everything
];
const fixture = {
  chainId: 4663, head: 25_000, genesisTime: GENESIS_TIME, blockTime: 1, maxLogRange: 4096,
  logs,
  code: { [F]: '0x6080604052', [G]: '0x6080604052', [CURVE]: '0x6080604052', [H]: '0xef0100' + 'ab'.repeat(20) },
  config: {
    token: TOKEN, chainId: 4663, deployBlock: 1, decimals: 18, confirmations: 0, treasury: TREAS,
    epochs: [
      { id: '1', start: iso(1000), end: iso(11000), poolTokens: '10000' },
      { id: '2', start: iso(11000), end: iso(21000), poolTokens: '777' },
      { id: '3', start: iso(21000), end: iso(31000), poolTokens: '1' },
    ],
    minTwabTokens: '50', maxShareBps: 2000, excludeContracts: true, includeContracts: [G],
    exclude: [
      { address: ZERO, reason: 'zero address' }, { address: DEAD, reason: 'burn address' },
      { address: CURVE, reason: 'Pons curve/pool' }, { address: TEAM, reason: 'team wallet' },
    ],
  },
};
const fxFile = path.join(tmp, 'fixture.json');
fs.writeFileSync(fxFile, JSON.stringify(fixture));
const baseConfig = normalizeConfig({ ...loadConfig(), confirmations: 0, ...fixture.config });
const mkIx = (fx = fixture, opts = {}) => createIndexer({ rpc: fixtureRpc(fx, { token: TOKEN }), config: baseConfig, cacheDir: null, ...opts });

/* ---------- config ---------- */
const real = loadConfig();
check('config.json loads: token, chainId 4663, 18 decimals, deploy block', real.token === TOKEN && real.chainId === 4663 && real.decimals === 18 && real.deployBlock === 129188988);
check('config excludes zero, dead and the auto-detected Pons curve', ['0x0000000000000000000000000000000000000000', DEAD, '0x8366a39cc670b4001a1121b8f6a443a643e40951'].every((a) => real.exclude.some((x) => lc(x.address) === a)));
check('config epochs are marked PLACEHOLDER', real.epochs.every((e) => /PLACEHOLDER/.test(e._status || '')));
check('config.treasury is a required key (TODO placeholder until the owner sets it)', 'treasury' in real && (() => { try { normalizeConfig({ ...real, treasury: undefined }); return false; } catch (e) { return /treasury/.test(e.message); } })());

/* ---------- pure math ---------- */
{
  const lr = largestRemainder(new Map([[addr(3), 1n], [addr(1), 1n], [addr(2), 1n]]), 7n);
  check('rounding: 7 wei across 3 equal holders = 3,2,2 (extra wei to lowest address)', lr.get(addr(1)) === 3n && lr.get(addr(2)) === 2n && lr.get(addr(3)) === 2n);
  const lr2 = largestRemainder(new Map([[addr(1), 1n], [addr(2), 2n], [addr(3), 4n]]), 10n);
  check('rounding: 10 wei by weights 1:2:4 = 1,3,6 (largest remainders win)', lr2.get(addr(1)) === 1n && lr2.get(addr(2)) === 3n && lr2.get(addr(3)) === 6n, [...lr2.values()].join(','));
  const one = allocate(new Map([[addr(1), 5n], [addr(2), 5n]]), 1n, 10000);
  check('rounding: a 1-wei pool goes to exactly one holder, the lower address', one.amounts.get(addr(1)) === 1n && one.amounts.get(addr(2)) === 0n);

  // cascading caps: cap 25%. W1 caps in round 1, which frees pool and pushes W2 over in round 2.
  const w = new Map([[addr(0x1), 1000n], [addr(0x2), 300n], ...[3, 4, 5, 6, 7].map((i) => [addr(i), 100n])]);
  const pool = 1_000_000n;
  const sol = solveCaps(w, pool, 2500);
  check('cap: cascading caps (W2 only crosses after W1 is capped)', sol.capped.has(addr(1)) && sol.capped.has(addr(2)) && sol.capped.size === 2 && sol.rounds === 3, `rounds ${sol.rounds}`);
  const al = allocate(w, pool, 2500);
  const sum = [...al.amounts.values()].reduce((s, v) => s + v, 0n);
  check('cap: excess redistributed to uncapped wallets, sum exact', sum === pool && al.amounts.get(addr(1)) === 250_000n && al.amounts.get(addr(2)) === 250_000n && al.amounts.get(addr(3)) === 100_000n);
  const inf = allocate(new Map([[addr(1), 9n], [addr(2), 1n], [addr(3), 1n]]), 1000n, 500);
  check('cap: infeasible cap (3 wallets x 5% < 100%) falls back to an exact equal split and is flagged', inf.infeasible && inf.amounts.get(addr(1)) === 334n && inf.amounts.get(addr(2)) === 333n);

  // property check with a deterministic PRNG: sum exact, nobody above cap, monotone in weight
  let seed = 42n; const rnd = (m) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return seed % m; };
  let ok = true; let why = '';
  for (let t = 0; t < 300 && ok; t++) {
    const n = Number(rnd(40n)) + 1; const bps = Number(rnd(3000n)) + 100;
    const ws = new Map(Array.from({ length: n }, (_, i) => [addr(i + 1), rnd(10n ** BigInt(Number(rnd(30n)) + 1)) + 1n]));
    const P = rnd(10n ** BigInt(Number(rnd(28n)) + 1)) + 1n;
    const r = allocate(ws, P, bps);
    const s = [...r.amounts.values()].reduce((a, v) => a + v, 0n);
    if (s !== P) { ok = false; why = `sum ${s} != ${P}`; }
    if (!r.infeasible) for (const v of r.amounts.values()) if (v > r.cap) { ok = false; why = `amount ${v} > cap ${r.cap}`; }
    const sorted = [...ws].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    for (let i = 1; i < sorted.length; i++) if (!r.infeasible && r.amounts.get(sorted[i][0]) + 1n < r.amounts.get(sorted[i - 1][0])) { ok = false; why = 'not monotone in weight'; }
  }
  check('property: 300 random pools/weights/caps -> exact sum, never above cap, monotone', ok, why);

  const bs = balanceSeconds([{ block: 5, logIndex: 0, from: ZERO, to: A, value: 10n }], (n) => n * 10, 0, 100);
  check('twab: balance counts from the block timestamp onwards (10 wei x 50 s)', bs.seconds.get(A) === 500n);
  check('canonical JSON sorts keys recursively', canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'x' } }) === '{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
}

/* ---------- indexer ---------- */
{
  const ix = mkIx();
  const got = await ix.syncLogs();
  check('indexer: adaptive chunks shrink on RPC range errors and still return every log', got.length === logs.length && ix.indexedTo() === fixture.head, `${got.length}/${logs.length}`);
  const cache = path.join(tmp, 'cache');
  const rpc1 = fixtureRpc(fixture, { token: TOKEN });
  await createIndexer({ rpc: rpc1, config: baseConfig, cacheDir: cache }).syncLogs();
  const rpc2 = fixtureRpc(fixture, { token: TOKEN });
  const again = await createIndexer({ rpc: rpc2, config: baseConfig, cacheDir: cache }).syncLogs();
  check('indexer: second run is served from cache (no eth_getLogs calls)', again.length === logs.length && !rpc2.calls.byMethod.eth_getLogs, JSON.stringify(rpc2.calls.byMethod));
  const fx2 = { ...fixture, head: 5000 };
  const ix2 = createIndexer({ rpc: fixtureRpc(fx2, { token: TOKEN }), config: { ...baseConfig, confirmations: 100 }, cacheDir: null });
  await ix2.syncLogs();
  check('indexer: never indexes past head - confirmations (reorg margin)', ix2.indexedTo() === 4900);
  check('indexer: block-at-time binary search finds the first block at or after a timestamp', await ix.blockAtOrAfter(GENESIS_TIME + 11000, 1, 25000) === 11000);
}

/* ---------- indexer: transfer spam (zero value, to oneself) is dropped, the cache is not rewritten for nothing ---------- */
{
  const S = '0x' + '5a'.repeat(20);
  const spam = Array.from({ length: 300 }, (_, i) => ({ block: 20_000 + i, logIndex: 0, from: S, to: i % 2 ? S : '0x' + (i + 1).toString(16).padStart(40, '0'), value: i % 2 ? '7' : '0' }));
  const fxS = { ...fixture, logs: [...fixture.logs, ...spam] };
  const ixS = createIndexer({ rpc: fixtureRpc(fxS, { token: TOKEN }), config: baseConfig, cacheDir: null });
  const got = await ixS.syncLogs();
  check('indexer: zero-value and from == to transfers are dropped at ingest (balances unchanged)', got.length === logs.length && got.every((l) => l.value !== 0n && l.from !== l.to), `${got.length}/${logs.length}`);
  // a cache written by an older version (format 1) with spam in it is pruned on load
  const cacheS = path.join(tmp, 'cache-spam');
  const dirS = path.join(cacheS, `${baseConfig.chainId}-${TOKEN}`);
  fs.mkdirSync(dirS, { recursive: true });
  const old = { token: TOKEN, chainId: baseConfig.chainId, deployBlock: baseConfig.deployBlock, toBlock: fxS.head, logs: [...fixture.logs, ...spam].map((l) => ({ ...l, tx: '0x' + String(l.block).padStart(64, '0'), from: l.from.toLowerCase(), to: l.to.toLowerCase(), value: String(l.value) })) };
  fs.writeFileSync(path.join(dirS, 'logs.json'), JSON.stringify(old));
  const rpcS = fixtureRpc(fxS, { token: TOKEN });
  const pruned = await createIndexer({ rpc: rpcS, config: baseConfig, cacheDir: cacheS }).syncLogs();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dirS, 'logs.json'), 'utf8'));
  check('indexer: an old cache with spam is pruned once and rewritten as format 2', pruned.length === logs.length && onDisk.format === 2 && onDisk.logs.length === logs.length && !rpcS.calls.byMethod.eth_getLogs);
  // nothing new: logs.json is not rewritten; the cursor alone moves, and a restart starts after it
  const mtime = fs.statSync(path.join(dirS, 'logs.json')).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const fxS2 = { ...fxS, head: fxS.head + 500 };
  const ix2 = createIndexer({ rpc: fixtureRpc(fxS2, { token: TOKEN }), config: baseConfig, cacheDir: cacheS });
  await ix2.syncLogs();
  const cursor = JSON.parse(fs.readFileSync(path.join(dirS, 'cursor.json'), 'utf8'));
  check('indexer: a sync that fetched nothing new does not rewrite logs.json (only the cursor moves)', fs.statSync(path.join(dirS, 'logs.json')).mtimeMs === mtime && cursor.toBlock === fxS2.head && cursor.logsToBlock === fxS.head);
  const rpc3 = fixtureRpc(fxS2, { token: TOKEN });
  const ix3 = createIndexer({ rpc: rpc3, config: baseConfig, cacheDir: cacheS });
  await ix3.syncLogs();
  check('indexer: a restart resumes after the cursor (no re-fetch of blocks without transfers)', ix3.indexedTo() === fxS2.head && !rpc3.calls.byMethod.eth_getLogs, JSON.stringify(rpc3.calls.byMethod));
}

/* ---------- compute: epoch 1 ---------- */
const out = path.join(tmp, 'out');
const r1 = await runCompute({ epoch: '1', 'offline-fixture': fxFile, out }, () => {});
const doc1 = r1.doc;
const rec = (a) => doc1.recipients.find((r) => lc(r.address) === lc(a));
const twab = (a) => BigInt(doc1.meta.twab[lc(a)] ?? 0);
const excludedReason = (a) => doc1.meta.excluded.find((x) => lc(x.address) === lc(a))?.reason;
check('compute: schema valid, recipients sum to the pool exactly', validatePayout(doc1).length === 0 && doc1.total === tok(10000).toString());
check('compute: holder for the full window has twab = balance', twab(A) === tok(1000));
check('compute: mid-epoch sale -> twab 750 (1000 for half, 500 for half)', twab(B) === tok(750));
check('compute: mid-epoch buyer and receiver of the sale', twab(C) === tok(1000) && twab(D) === tok(250));
check('compute: mint from zero mid-epoch counts from the mint (400 for 6000 of 10000 s)', twab(M) === tok(240));
check('compute: burn to zero stops accruing (300 for 2000 of 10000 s = 60)', twab(X) === tok(60) && !!rec(X));
check('compute: buyer 1 second before the end gets ~0 (twab 0.1 token, below min, not paid)', twab(E) === tok(1) / 10n && !rec(E) && doc1.meta.belowMin.some((b) => lc(b.address) === E));
check('compute: static exclusions (curve, team, dead) are excluded with reasons', /curve/.test(excludedReason(CURVE)) && /team/.test(excludedReason(TEAM)) && /burn/.test(excludedReason(DEAD)) && !rec(CURVE) && !rec(TEAM) && !rec(DEAD));
check('compute: config.treasury is always excluded', /treasury/.test(excludedReason(TREAS)) && !rec(TREAS));
check('compute: refuses while config.treasury is a placeholder', await throwsLike(() => computeEpoch({ config: { ...baseConfig, treasury: 'TODO(owner)' }, epochId: '1', ix: mkIx(), prevManifest: GENESIS }), /treasury/));
check('compute: zero address never holds a balance or appears anywhere', !(lc(ZERO) in doc1.meta.twab) && !rec(ZERO));
check('compute: smart contract excluded unless allowlisted', /smart contract/.test(excludedReason(F)) && !rec(F) && !!rec(G));
check('compute: EIP-7702 delegated EOA counts as a wallet', !!rec(H) && doc1.meta.codeCheck.kinds[H] === 'delegated');
check('compute: whale capped at maxShareBps (20%) exactly', rec(W).amount === (tok(10000) * 2000n / 10000n).toString() && rec(W).capped === true && rec(W).shareBps === 2000);
{
  // uncapped wallets share the remaining 80% in proportion to twab
  const free = doc1.recipients.filter((r) => !r.capped);
  const tw = free.reduce((s, r) => s + BigInt(r.twab), 0n);
  const okProp = free.every((r) => { const exact = BigInt(r.twab) * tok(8000); const a = BigInt(r.amount) * tw; return a <= exact + tw && a + tw >= exact; });
  check('compute: excess redistributed pro-rata to uncapped wallets (within 1 wei)', okProp);
}
check('compute: recipients sorted by address, checksummed', doc1.recipients.every((r, i, a) => r.address === checksum(r.address) && (i === 0 || lc(a[i - 1].address) < lc(r.address))));
{
  const { manifest, ...rest } = doc1;
  check('compute: epoch 1 prevManifest is 64 zeros, manifest = sha256(canonical JSON without manifest)', doc1.prevManifest === GENESIS && manifest === createHash('sha256').update(canonical(rest)).digest('hex'));
}
check('compute: rewards.csv has address,twab,shareBps,amount', fs.readFileSync(path.join(r1.dir, 'rewards.csv'), 'utf8').startsWith('address,twab,shareBps,amount\n') && fs.readFileSync(path.join(r1.dir, 'rewards.csv'), 'utf8') === toCsv(doc1));
check('compute: no site files without --export-site', r1.site === null && !fs.existsSync(path.join(tmp, 'site')));

/* ---------- determinism ---------- */
{
  const outB = path.join(tmp, 'outB');
  const again = await runCompute({ epoch: '1', 'offline-fixture': fxFile, out: outB }, () => {});
  const same = ['rewards.json', 'rewards.csv'].every((f) => fs.readFileSync(path.join(r1.dir, f)).equals(fs.readFileSync(path.join(again.dir, f))));
  check('determinism: two independent runs -> identical bytes and manifest', same && again.doc.manifest === doc1.manifest);
  const shuffled = { ...fixture, logs: [...fixture.logs].reverse() };
  const d3 = await computeEpoch({ config: baseConfig, epochId: '1', ix: mkIx(shuffled), prevManifest: GENESIS });
  check('determinism: log order from the RPC does not matter', d3.manifest === doc1.manifest);
  check('compute: refuses an epoch that has not ended at the confirmed head', await throwsLike(() => computeEpoch({ config: baseConfig, epochId: '3', ix: mkIx(), prevManifest: GENESIS }), /not ended/));
}

/* ---------- hash chain + site export + verify ---------- */
const site = path.join(tmp, 'site');
const r2 = await runCompute({ epoch: '2', 'offline-fixture': fxFile, out, 'export-site': true, 'site-dir': site, 'generated-at': '2027-01-01T00:00:00Z' }, () => {});
const doc2 = r2.doc;
check('chain: epoch 2 prevManifest == epoch 1 manifest', doc2.prevManifest === doc1.manifest && doc2.meta.epoch.prevId === '1');
check('compute: epoch 2 seller has a partial twab, pool of 777 tokens exact', BigInt(doc2.meta.twab[A]) === tok(400) && doc2.total === tok(777).toString());
{
  const latest = JSON.parse(fs.readFileSync(path.join(site, 'latest.json'), 'utf8'));
  const ep = JSON.parse(fs.readFileSync(path.join(site, 'epoch-2.json'), 'utf8'));
  const k = Object.keys(latest.holders)[0];
  check('site export: epoch-2.json and latest.json with the slim shape', JSON.stringify(ep) === JSON.stringify(latest) && latest.id === '2' && latest.manifest === doc2.manifest && latest.prevManifest === doc1.manifest
    && latest.window.start === iso(11000) && latest.pool === tok(777).toString() && latest.holderCount === doc2.recipients.length && latest.excludedCount === doc2.meta.counts.excluded
    && k === lc(k) && typeof latest.holders[k].shareBps === 'number' && latest.generatedAt === '2027-01-01T00:00:00Z');
}
{
  const v = await verifyFile(path.join(r2.dir, 'rewards.json'), { recompute: true, fixturePath: fxFile });
  check('verify: epoch 2 passes manifest, sum, chain to genesis and recompute', v.ok && v.checks.length >= 6 && v.checks.find((c) => /recompute/.test(c.name))?.ok === true, v.checks.filter((c) => c.ok === false).map((c) => c.name).join('; '));

  // tamper 1: change an amount in epoch 2 without re-hashing
  const tdir = path.join(tmp, 'tamper', 'epoch-2'); fs.mkdirSync(tdir, { recursive: true });
  fs.cpSync(path.join(out, 'epoch-1'), path.join(tmp, 'tamper', 'epoch-1'), { recursive: true });
  const t = JSON.parse(fs.readFileSync(path.join(r2.dir, 'rewards.json'), 'utf8'));
  t.recipients[0].amount = (BigInt(t.recipients[0].amount) + 1n).toString(); t.recipients[1].amount = (BigInt(t.recipients[1].amount) - 1n).toString();
  fs.writeFileSync(path.join(tdir, 'rewards.json'), stableJson(t));
  const v1 = await verifyFile(path.join(tdir, 'rewards.json'));
  check('verify: tampered amount (sum preserved) -> manifest mismatch detected', !v1.ok && v1.checks.find((c) => c.name === 'manifest matches content').ok === false);
  // tamper 2: attacker edits epoch 1 and re-hashes it -> epoch 2 link breaks
  const t1 = JSON.parse(fs.readFileSync(path.join(out, 'epoch-1', 'rewards.json'), 'utf8'));
  t1.recipients[0].address = checksum(addr(0xbad)); t1.manifest = manifestOf(t1);
  fs.writeFileSync(path.join(tmp, 'tamper', 'epoch-1', 'rewards.json'), stableJson(t1));
  fs.writeFileSync(path.join(tdir, 'rewards.json'), stableJson(doc2));
  const v2 = await verifyFile(path.join(tdir, 'rewards.json'));
  check('verify: re-hashed edit of an earlier epoch breaks the hash chain', !v2.ok && v2.checks.some((c) => /prevManifest ==/.test(c.name) && c.ok === false));
  // tamper 3: sum no longer equals total
  const t3 = { ...doc1, recipients: doc1.recipients.slice(1) }; t3.manifest = manifestOf(t3);
  fs.writeFileSync(path.join(tmp, 'tamper', 'epoch-1', 'rewards.json'), stableJson(t3));
  const v3 = await verifyFile(path.join(tmp, 'tamper', 'epoch-1', 'rewards.json'));
  check('verify: recipients not summing to total is caught even with a valid manifest', !v3.ok && v3.checks[0].ok === false);
}

/* ---------- site index (M3) + independent code re-check (M1) ---------- */
{
  await runCompute({ epoch: '1', 'offline-fixture': fxFile, out, 'export-site': true, 'site-dir': site, 'generated-at': '2027-01-02T00:00:00Z' }, () => {});
  const latest = JSON.parse(fs.readFileSync(path.join(site, 'latest.json'), 'utf8'));
  const index = JSON.parse(fs.readFileSync(path.join(site, 'index.json'), 'utf8'));
  check('site export: re-exporting an older epoch does not move latest.json backwards', latest.id === '2' && latest.manifest === doc2.manifest);
  check('site export: index.json lists every exported epoch in order with window, pool, holderCount, manifest, file',
    index.epochs.map((e) => e.id).join(',') === '1,2' && index.epochs[0].file === 'epoch-1.json' && index.epochs[1].manifest === doc2.manifest
    && index.epochs[0].window.end === iso(11000) && index.epochs[0].pool === tok(10000).toString() && index.epochs[0].holderCount === doc1.recipients.length);

  // forged classification: EOA A marked as a contract, file re-hashed, recompute reuses it -> bytes match
  const cc = doc1.meta.codeCheck;
  const forged = await computeEpoch({ config: baseConfig, epochId: '1', ix: mkIx(), prevManifest: GENESIS, codeOracle: { ...cc, kinds: { ...cc.kinds, [A]: 'contract' } } });
  const fdir = path.join(tmp, 'm1', 'epoch-1'); fs.mkdirSync(fdir, { recursive: true });
  fs.writeFileSync(path.join(fdir, 'rewards.json'), stableJson(forged));
  const vf = await verifyFile(path.join(fdir, 'rewards.json'), { recompute: true, fixturePath: fxFile });
  check('verify M1: forged codeCheck (EOA marked contract) is caught even though recompute is byte-identical',
    !vf.ok && vf.checks.find((c) => /recompute/.test(c.name))?.ok === true && vf.checks.some((c) => /consistent with code/.test(c.name) && c.ok === false && c.detail.includes(A)));
  // forged the other way: a contract marked as a wallet
  const kinds2 = { ...cc.kinds }; delete kinds2[F];
  const forged2 = await computeEpoch({ config: baseConfig, epochId: '1', ix: mkIx(), prevManifest: GENESIS, codeOracle: { ...cc, kinds: kinds2 } });
  fs.writeFileSync(path.join(fdir, 'rewards.json'), stableJson(forged2));
  const vf2 = await verifyFile(path.join(fdir, 'rewards.json'), { recompute: true, fixturePath: fxFile });
  check('verify M1: contract treated as a wallet fails with "deployed after end block? needs archive RPC"', !vf2.ok && vf2.checks.some((c) => c.ok === false && /deployed after end block\? needs archive RPC/.test(c.detail)));
  const early = { ...doc1, meta: { ...doc1.meta, codeCheck: { ...cc, block: doc1.meta.epoch.endBlock - 1 } } }; early.manifest = manifestOf(early);
  fs.writeFileSync(path.join(fdir, 'rewards.json'), stableJson(early));
  const vf3 = await verifyFile(path.join(fdir, 'rewards.json'), { recompute: true, fixturePath: fxFile });
  check('verify M1: codeCheck.block before the end block is rejected', !vf3.ok && await throwsLike(() => computeEpoch({ config: baseConfig, epochId: '1', ix: mkIx(), prevManifest: GENESIS, codeOracle: early.meta.codeCheck }), /before the end block/));
  const good = await verifyFile(path.join(r1.dir, 'rewards.json'), { recompute: true, fixturePath: fxFile });
  const cls = good.checks.filter((c) => /classification/.test(c.name));
  check('verify M1: genuine file passes the code re-check at head and at codeCheck.block', good.ok && cls.length === 2 && cls.every((c) => c.ok === true));
}

/* ---------- pay.mjs with a fake chain (no network) ---------- */
function fakeChain({ chainId = 4663, address = checksum(TREAS), balance = tok(10_000), decimals = 18, crashOnWait = null, dropOnSend = null, revertTo = null, history = [] } = {}) {
  const st = { nonce: 0, txs: new Map(), paid: new Map(), balance, sends: 0, waits: 0, signs: 0, calls: 0, history: [...history], revertTo };
  const c = {
    st, address,
    chainId: async () => chainId,
    tokenDecimals: async () => decimals,
    tokenBalance: async () => st.balance,
    ethBalance: async () => E18,
    gasPrice: async () => 10_000_000n,
    estimateTransferGas: async () => 60_000n,
    nonce: async () => st.nonce,
    transfersFrom: async (token, owner, fromBlock) => st.history.filter((h) => h.block >= fromBlock),
    signTransfer: async ({ to, amount, nonce }) => { const raw = JSON.stringify({ to, amount: String(amount), nonce, salt: st.signs++ }); return { raw, hash: '0x' + createHash('sha256').update(raw).digest('hex') }; },
    sendRaw: async (raw) => {
      st.sends++;
      if (dropOnSend === st.sends) throw new Error('socket hang up (simulated)');
      const t = JSON.parse(raw); const hash = '0x' + createHash('sha256').update(raw).digest('hex');
      if (t.nonce !== st.nonce) throw new Error('nonce too low');
      st.nonce++;
      if (st.revertTo && lc(t.to) === lc(st.revertTo)) { st.txs.set(hash, { status: 'reverted', blockNumber: 20_000 + st.nonce }); return; }
      st.balance -= BigInt(t.amount);
      st.paid.set(lc(t.to), (st.paid.get(lc(t.to)) || 0) + 1);
      st.history.push({ to: lc(t.to), value: BigInt(t.amount), txHash: hash, block: 20_000 + st.nonce });
      st.txs.set(hash, { status: 'success', blockNumber: 20_000 + st.nonce });
    },
    receipt: async (h) => st.txs.get(h) || null,
    waitReceipt: async (h) => { st.waits++; if (crashOnWait === st.waits) throw new Error('simulated crash'); const r = st.txs.get(h); if (!r) throw new Error('timeout waiting for receipt'); return r; },
    txKnown: async (h) => st.txs.has(h),
  };
  // count every chain call so "refused before any network call" can be asserted
  for (const k of Object.keys(c)) if (typeof c[k] === 'function') { const f = c[k]; c[k] = (...a) => { st.calls++; return f(...a); }; }
  return c;
}
{
  const payDir = path.join(tmp, 'pay'); fs.mkdirSync(payDir);
  const file = path.join(payDir, 'rewards.json');
  fs.copyFileSync(path.join(r1.dir, 'rewards.json'), file);
  const quiet = () => {};
  const n = doc1.recipients.length;
  let jn = 0;
  const jdir = () => path.join(tmp, 'journals', String(jn++));
  const expectManifest = doc1.manifest;
  const confirm = async () => doc1.manifest.slice(0, 8);
  const P = (o) => runPay({ file, config: baseConfig, log: quiet, confirm, expectManifest, ...o });
  const forge = (mut) => { const d = JSON.parse(fs.readFileSync(file, 'utf8')); mut(d); d.manifest = manifestOf(d); const f = path.join(payDir, `forged-${jn++}.json`); fs.writeFileSync(f, JSON.stringify(d)); return { f, d }; };
  const paidOnce = (c) => doc1.recipients.every((r) => c.st.paid.get(lc(r.address)) === 1);

  {
    // no holder payouts (owner decision, 2026-12-05): without the test switch a holder epoch file is refused, even a dry run
    const c0 = fakeChain(); const j0 = jdir();
    const dr = await runPayRaw({ file, config: baseConfig, log: quiet, chain: c0, journalDir: j0 });
    const sd = await runPayRaw({ file, config: baseConfig, log: quiet, chain: c0, journalDir: j0, send: true, confirm, expectManifest });
    check('pay: a holder epoch file (kind "rewards") is refused, dry run and --send, nothing sent, no journal',
      !dr.ok && !sd.ok && c0.st.sends === 0 && dr.lines.some((l) => /holder epochs\) is retired/.test(l)) && !fs.existsSync(path.join(j0, 'rewards-1.jsonl')), [...dr.lines, ...sd.lines].join(' | '));
  }
  const fc = fakeChain(); const jd0 = jdir();
  const dry = await P({ chain: fc, journalDir: jd0, expectManifest: undefined });
  check('pay: dry run verifies manifest, constants, recipients, total, treasury balance and gas; sends nothing',
    dry.mode === 'dry-run' && dry.ok && fc.st.sends === 0 && !fs.existsSync(path.join(jd0, 'rewards-1.jsonl'))
    && dry.lines.some((l) => /✓ manifest verified/.test(l)) && dry.lines.some((l) => new RegExp(`recipients ${n}, total 10,000\\.0000 LEEWAY`).test(l))
    && dry.lines.some((l) => /treasury .*10,000\.0000 LEEWAY/.test(l)) && dry.lines.some((l) => /gas: ~60000 per transfer/.test(l)), dry.lines.join(' | '), true);

  // H1: the file cannot choose token, chain, decimals or total
  {
    const c = fakeChain();
    const { f, d } = forge((x) => { x.token = '0x1111111111111111111111111111111111111111'; x.decimals = 30; });
    const r = await runPay({ file: f, config: baseConfig, log: quiet, chain: c, confirm: async () => d.manifest.slice(0, 8), send: true, expectManifest: d.manifest, journalDir: jdir() });
    check('pay H1: swapped token + decimals 30 (re-hashed) refused before any network call', !r.ok && c.st.calls === 0 && r.lines.some((l) => /is not \$LEEWAY/.test(l)) && r.lines.some((l) => /decimals 30 is not 18/.test(l)));
    check('pay H1: amounts displayed with hard-coded 18 decimals, not the file\'s', r.lines.some((l) => /total 10,000\.0000 LEEWAY/.test(l)));
    const { f: f2 } = forge((x) => { x.chainId = 1; });
    const r2c = await runPay({ file: f2, config: baseConfig, log: quiet, chain: fakeChain(), journalDir: jdir() });
    check('pay H1: file chainId other than 4663 refused', !r2c.ok && r2c.lines.some((l) => /chainId 1 is not 4663/.test(l)));
    const r3 = await P({ chain: fakeChain({ decimals: 6 }), journalDir: jdir() });
    check('pay H1: on-chain decimals() != 18 refused', !r3.ok && r3.lines.some((l) => /decimals\(\) on chain is 6/.test(l)));
    const r4 = await P({ chain: fakeChain(), send: true, expectManifest: undefined, journalDir: jdir() });
    const r5 = await P({ chain: fakeChain(), send: true, expectManifest: 'ab'.repeat(32), journalDir: jdir() });
    check('pay H1: --send requires --expect-manifest and it must match', !r4.ok && r4.lines.some((l) => /requires --expect-manifest/.test(l)) && !r5.ok && r5.lines.some((l) => /does not match/.test(l)));
    const { f: f6, d: d6 } = forge((x) => { x.recipients[0].amount = (BigInt(x.recipients[0].amount) + tok(5_000_000)).toString(); x.total = (BigInt(x.total) + tok(5_000_000)).toString(); });
    const r6 = await runPay({ file: f6, config: baseConfig, log: quiet, chain: fakeChain(), send: true, expectManifest: d6.manifest, journalDir: jdir() });
    check('pay H1: total that differs from the configured epoch pool refused', !r6.ok && r6.lines.some((l) => /!= configured pool 10,000\.0000 for epoch 1/.test(l)));
    const r7 = await P({ chain: fakeChain(), maxTotal: '9999', journalDir: jdir() });
    const r8 = await P({ chain: fakeChain(), maxTotal: '10000', journalDir: jdir() });
    check('pay H1: --max-total enforced', !r7.ok && r7.lines.some((l) => /exceeds --max-total/.test(l)) && r8.ok);
    // contest files: total must be prizeWei x winners
    const contest = (prize, amounts) => {
      const d = { kind: 'contest', id: 'c1', token: checksum(TOKEN), chainId: 4663, decimals: 18, total: amounts.reduce((s, a) => s + a, 0n).toString(),
        recipients: amounts.map((a, i) => ({ address: checksum(addr(0x500 + i)), amount: a.toString() })), meta: { ...(prize !== null && { prizeWei: prize.toString() }), drawBlock: 0 }, prevManifest: GENESIS };
      d.manifest = manifestOf(d); const f = path.join(payDir, `contest-${jn++}.json`); fs.writeFileSync(f, JSON.stringify(d)); return f;
    };
    const okC = await runPay({ file: contest(tok(100), [tok(100), tok(100), tok(100)]), config: baseConfig, log: quiet, chain: fakeChain(), journalDir: jdir() });
    const badC = await runPay({ file: contest(tok(100), [tok(100), tok(200)]), config: baseConfig, log: quiet, chain: fakeChain(), journalDir: jdir() });
    const noP = await runPay({ file: contest(null, [tok(100)]), config: baseConfig, log: quiet, chain: fakeChain(), journalDir: jdir() });
    check('pay H1: contest total must equal prizeWei x winners', okC.ok && !badC.ok && badC.lines.some((l) => /prizeWei x 2 winners/.test(l)) && !noP.ok && noP.lines.some((l) => /no meta.prizeWei/.test(l)));
  }

  // M5 + L2: signer, reject list, address validation, all before sending anything
  {
    const r = await P({ chain: fakeChain({ address: checksum(addr(0x8888)) }), send: true, journalDir: jdir() });
    check('pay M5: signer other than config.treasury refused', !r.ok && r.lines.some((l) => /is not config.treasury/.test(l)));
    const rp = await P({ chain: fakeChain(), send: true, config: { ...baseConfig, treasury: 'TODO(owner)' }, journalDir: jdir() });
    check('pay M5: --send refused while config.treasury is a placeholder', !rp.ok && rp.lines.some((l) => /treasury is not set/.test(l)));
    const bad = [];
    for (const [who, a] of [['treasury', TREAS], ['Pons pool', CURVE], ['dEaD', DEAD], ['zero', ZERO], ['token', TOKEN], ['team', TEAM]]) {
      const c = fakeChain();
      const { f, d } = forge((x) => { x.recipients[x.recipients.length - 1].address = checksum(a); });
      const rr = await runPay({ file: f, config: baseConfig, log: quiet, chain: c, confirm: async () => d.manifest.slice(0, 8), send: true, expectManifest: d.manifest, journalDir: jdir() });
      if (rr.ok || c.st.sends !== 0 || !rr.lines.some((l) => /must never be paid/.test(l))) bad.push(who);
    }
    check('pay M5: recipient = treasury / Pons pool / dEaD / zero / token / config exclusion refused, nothing sent', bad.length === 0, bad.join(','));
    const good = checksum(addr(0xabcdef)); const BADSUM = good.slice(0, -6) + good.slice(-6).replace(/[a-fA-F]/g, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
    const c2 = fakeChain();
    const { f: fb, d: db } = forge((x) => { x.recipients[x.recipients.length - 1].address = BADSUM; });
    const rb = await runPay({ file: fb, config: baseConfig, log: quiet, chain: c2, confirm: async () => db.manifest.slice(0, 8), send: true, expectManifest: db.manifest, journalDir: jdir() });
    check('pay L2: bad checksum on the LAST recipient refused up front; nobody paid', !rb.ok && c2.st.calls === 0 && c2.st.sends === 0 && rb.lines.some((l) => /not a valid \(checksummed\) address/.test(l)));
  }

  const wrong = await P({ send: true, chain: fakeChain(), confirm: async () => 'deadbeef', journalDir: jdir() });
  check('pay: wrong confirmation -> nothing sent', !wrong.ok && wrong.lines.some((l) => /confirmation did not match/.test(l)));
  const poor = await P({ send: true, chain: fakeChain({ balance: tok(9999) }), journalDir: jdir() });
  check('pay: treasury balance below total -> refuses to send', !poor.ok && poor.lines.some((l) => /treasury balance/.test(l)));
  const noKey = await P({ send: true, chain: { ...fakeChain(), address: null }, journalDir: jdir() });
  check('pay: --send without a key -> refuses', !noKey.ok && noKey.lines.some((l) => /no treasury key/.test(l)));
  const td = JSON.parse(fs.readFileSync(file, 'utf8')); td.recipients[0].address = checksum(addr(0xbad)); const tf = path.join(payDir, 'tampered.json'); fs.writeFileSync(tf, JSON.stringify(td));
  const tam = await runPay({ file: tf, config: baseConfig, log: quiet, chain: fakeChain(), send: true, confirm, expectManifest, journalDir: jdir() });
  check('pay: tampered file fails the manifest check and sends nothing', !tam.ok && tam.lines[0].startsWith('✕ manifest MISMATCH'));

  // batch, crash, resume (journal at a fixed path keyed by kind+id)
  const JD = jdir(); const jfile = path.join(JD, 'rewards-1.jsonl');
  const chain = fakeChain({ crashOnWait: 4 });
  const b1 = await P({ send: true, maxRecipients: 2, chain, journalDir: JD });
  check('pay: --max-recipients 2 pays exactly 2 and journals them at payouts/rewards-1.jsonl', b1.ok && b1.sent === 2 && readJournal(jfile).filter((e) => e.status === 'confirmed').length === 2 && journalPath(doc1, JD) === jfile);
  let crashed = false;
  try { await P({ send: true, chain, journalDir: JD }); } catch (e) { crashed = /simulated crash/.test(e.message); }
  const j = readJournal(jfile);
  check('pay: journal entries carry address, amount, txHash, status, at', crashed && j.every((e) => e.address && e.amount && /^0x[0-9a-f]{64}$/.test(e.txHash) && e.status && e.at) && j.at(-1).status === 'pending');
  const resumed = await P({ send: true, chain, journalDir: JD });
  check('pay: crash after a mined-but-unrecorded tx -> resume recovers it and pays only the rest', resumed.ok && paidOnce(chain) && chain.st.paid.size === n && resumed.sent === n - 4 && resumed.lines.some((l) => /recovered/.test(l)), resumed.lines.join(' | '), true);
  check('pay: treasury paid exactly the total, nobody twice', chain.st.balance === 0n && chain.st.sends === n);
  const rerun = await P({ send: true, chain, journalDir: JD });
  check('pay: rerun after completion sends nothing', rerun.ok && rerun.sent === 0 && chain.st.sends === n);

  // H2: copying the file elsewhere or losing the journal cannot cause a second payment
  const copy = path.join(tmp, 'elsewhere', 'rewards.json'); fs.mkdirSync(path.dirname(copy)); fs.copyFileSync(file, copy);
  const rc = await runPay({ file: copy, config: baseConfig, log: quiet, chain, confirm, expectManifest, send: true, journalDir: JD });
  check('pay H2: same file copied to another folder pays nobody again (journal keyed by kind+id)', rc.ok && rc.sent === 0 && chain.st.sends === n);
  const lostDir = jdir();
  const rl = await runPay({ file: copy, config: baseConfig, log: quiet, chain, confirm, expectManifest, send: true, journalDir: lostDir });
  const matchTx = chain.st.history.filter((h) => h.block >= 20_000).map((h) => h.txHash);
  check('pay H2: lost journal -> the treasury scan finds every payment; unrecorded matches stop the run (nothing sent) and are listed for --accept-chain-match', !rl.ok && chain.st.sends === n && matchTx.every((t) => rl.lines.some((l) => l.includes(t))));
  const rla = await runPay({ file: copy, config: baseConfig, log: quiet, chain, confirm, expectManifest, send: true, journalDir: lostDir, acceptChainMatch: matchTx });
  check('pay H2: with --accept-chain-match the payments are recorded (chain-accepted), nothing sent again', rla.ok && rla.sent === 0 && chain.st.sends === n && readJournal(path.join(lostDir, 'rewards-1.jsonl')).filter((e) => e.source === 'chain-accepted').length === n);
  const { f: other, d: od } = forge((x) => { x.meta.note = 'different file, same kind+id'; });
  const ro = await runPay({ file: other, config: baseConfig, log: quiet, chain: fakeChain(), confirm: async () => od.manifest.slice(0, 8), expectManifest: od.manifest, send: true, journalDir: JD });
  check('pay H2: journal for the same kind+id with a different manifest refused', !ro.ok && ro.lines.some((l) => /different manifest/.test(l)));
  const victim = doc1.recipients[3];
  const cd = fakeChain({ history: [{ to: lc(victim.address), value: 123n, txHash: '0x' + '1'.repeat(64), block: 11_500 }] });
  const rd = await P({ send: true, chain: cd, journalDir: jdir() });
  check('pay H2: recipient already paid a different amount since the end block -> refuse, nothing sent', !rd.ok && cd.st.sends === 0 && rd.lines.some((l) => l.includes(victim.address) && /file says/.test(l)));
  const cp = fakeChain({ history: [{ to: lc(victim.address), value: BigInt(victim.amount), txHash: '0x' + '2'.repeat(64), block: 11_500 }, { to: lc(victim.address), value: 999n, txHash: '0x' + '3'.repeat(64), block: 5 }] });
  const rpp0 = await P({ send: true, chain: cp, journalDir: jdir() });
  const rpp = await P({ send: true, chain: cp, journalDir: jdir(), acceptChainMatch: ['0x' + '2'.repeat(64)] });
  check('pay H2: an exact, unrecorded payment since the end block stops the run until accepted; then it counts as done; older transfers ignored', !rpp0.ok && rpp0.sent === 0 && rpp.ok && rpp.sent === n - 1 && !cp.st.paid.has(lc(victim.address)));

  // dropped tx: signed + journaled, broadcast failed -> resend reuses the same nonce
  const JD2 = jdir(); const c2 = fakeChain({ dropOnSend: 2 });
  let threw = false;
  try { await P({ send: true, chain: c2, journalDir: JD2 }); } catch { threw = true; }
  const pend = readJournal(path.join(JD2, 'rewards-1.jsonl')).at(-1);
  const res2 = await P({ send: true, chain: c2, journalDir: JD2 });
  const resent = readJournal(path.join(JD2, 'rewards-1.jsonl')).filter((e) => lc(e.address) === lc(pend.address));
  check('pay: dropped tx is re-sent with the same nonce, everyone paid once', threw && pend.status === 'pending' && res2.ok && paidOnce(c2) && resent.at(-1).status === 'confirmed' && resent.at(-1).nonce === pend.nonce);

  // L1: a reverted transfer stops the run; --retry-failed <address> sends it again
  const JD3 = jdir(); const loser = doc1.recipients[2].address;
  const c3 = fakeChain({ revertTo: loser });
  const f1 = await P({ send: true, chain: c3, journalDir: JD3 });
  const f2 = await P({ send: true, chain: c3, journalDir: JD3 });
  check('pay L1: revert stops the run; rerun without --retry-failed refuses with the right hint', !f1.ok && f1.lines.some((l) => l.includes(`--retry-failed ${loser}`)) && !f2.ok && f2.lines.some((l) => l.includes(`--retry-failed ${loser}`)) && c3.st.paid.size === 2);
  c3.st.revertTo = null; // the owner fixed the cause
  const f3 = await P({ send: true, chain: c3, journalDir: JD3, retryFailed: [loser] });
  check('pay L1: --retry-failed <address> re-sends the failed one, everyone paid once', f3.ok && paidOnce(c3) && readJournal(path.join(JD3, 'rewards-1.jsonl')).filter((e) => e.address === loser).at(-1).status === 'confirmed');

  // L5: key handling
  check('pay L5: key loader accepts a 32-byte hex key with or without 0x, none when unset', loadKey({ env: { LEEWAY_TREASURY_KEY: 'ab'.repeat(32) } }).key === '0x' + 'ab'.repeat(32) && loadKey({ env: {} }).key === null);
  let msg = '';
  try { loadKey({ env: { LEEWAY_TREASURY_KEY: 'zz' + 'secret'.repeat(10) } }); } catch (e) { msg = e.message; }
  check('pay L5: key error message never contains the key', msg.length > 0 && !msg.includes('secret'));
  const kf = path.join(tmp, 'treasury.key'); fs.writeFileSync(kf, 'cd'.repeat(32)); try { fs.chmodSync(kf, 0o644); } catch { /* windows */ }
  const kw = loadKey({ keyFile: kf, platform: 'linux' }); const kwin = loadKey({ keyFile: kf, platform: 'win32' });
  check('pay L5: world-readable key file triggers a warning (without the key in it)', kw.key === '0x' + 'cd'.repeat(32) && kw.warnings.length === 1 && /chmod 600/.test(kw.warnings[0]) && !kw.warnings[0].includes('cdcd') && kwin.warnings.length === 0);
  const readme = fs.readFileSync(path.join(HERE, 'README.md'), 'utf8');
  check('pay L5: README never suggests an inline LEEWAY_TREASURY_KEY=… (shell history)', !/LEEWAY_TREASURY_KEY=/.test(readme) && /--key-file/.test(readme));
}

/* ---------- LIVE read-only check ---------- */
if (process.env.LEEWAY_SKIP_LIVE === '1') console.log('– live check skipped (LEEWAY_SKIP_LIVE=1)');
else {
  try {
    const cfg = loadConfig();
    const ix = createIndexer({ rpc: httpRpc(cfg.rpc, { timeout: 20_000 }), config: cfg, cacheDir: DEFAULT_CACHE });
    const cid = await ix.chainId();
    check('live: RPC chainId is 4663', cid === 4663, String(cid));
    const before = await httpRpc(cfg.rpc).request({ method: 'eth_getLogs', params: [{ address: cfg.token, fromBlock: '0x' + (cfg.deployBlock - 5_000_000).toString(16), toBlock: '0x' + (cfg.deployBlock - 1).toString(16) }] });
    check('live: no token logs before deployBlock', before.length === 0);
    const ll = await ix.syncLogs();
    check('live: first Transfer is at deployBlock', ll[0]?.block === cfg.deployBlock, `${ll.length} transfers to block ${ix.indexedTo()}`);
    const bal = replayBalances(ll);
    const sum = [...bal.values()].reduce((s, v) => s + v, 0n);
    const supply = await ix.totalSupply(ix.indexedTo());
    check('live: sum of replayed balances == totalSupply (eth_call at the same block)', sum === supply, `${fmtUnits(sum)} vs ${fmtUnits(supply)}`);
    const top = [...bal].sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)).slice(0, 10);
    const kinds = await ix.codeKinds(top.map((t) => t[0]), ix.indexedTo());
    const exReason = new Map(cfg.exclude.map((x) => [lc(x.address), x.reason]));
    console.log(`  holders with a balance: ${bal.size}; top 10 at block ${ix.indexedTo()}:`);
    top.forEach(([a, v], i) => console.log(`  ${String(i + 1).padStart(2)}. ${checksum(a)}  ${fmtUnits(v, 18, 2).padStart(16)}  ${(Number((v * 10000n) / supply) / 100).toFixed(2).padStart(6)}%  ${kinds.get(a).padEnd(9)}${exReason.has(a) ? `  [excluded: ${exReason.get(a)}]` : ''}`));
  } catch (e) {
    console.log(`– live check skipped (network: ${String(e.shortMessage || e.message).split('\n')[0]})`);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall rewards checks passed');
process.exit(failed ? 1 : 0);
