// In-process gateway for test/redteam-presets-r7.js (red team presets R7, L1 and L4): createGateway with the real modules
// and an ActionIds with a fake clock (and small caps), so the day a held record is kept and the pool of IDs no prepare
// named can be shown without waiting a day or making 1024 calls. Run with the suite's isolated env; prints one JSON line.
//   argv: <src dir URL> <mode> <index.js path> <chain stub URL>; env RT7_MAX, RT7_BOUND (caps), RT7_N (bogus calls)
//   lazy          the owner denies the request of a held X; no execute reads it; a day later the same prepare answers X
//   lazy-pending  as lazy, but the owner decides only after the day (the request was still pending at the sweep)
//   flood         RT7_N executes of IDs no prepare named, then an honest prepare and its execute
import { spawnSync } from 'node:child_process';
const [SRC, mode, CLI, PRELOAD] = process.argv.slice(2);
const G = await import(`${SRC}/mcpgateway.js`);
const U = await import(`${SRC}/upstreams.js`);
const [X, P, A, T, I] = await Promise.all([import(`${SRC}/execute.js`), import(`${SRC}/policy.js`), import(`${SRC}/approvals.js`), import(`${SRC}/tools.js`), import(`${SRC}/idempotency.js`)]);
let clock = Date.now();
const actionIds = new G.ActionIds({ now: () => clock, max: Number(process.env.RT7_MAX || 4096), boundMax: Number(process.env.RT7_BOUND || 1024) });
const u = U.loadUpstreams(process.env);
if (u.errors?.length) { console.log(JSON.stringify({ error: u.errors })); process.exit(1); }
const gw = await G.createGateway({ upstreams: u.upstreams, deps: { X, P, A, I, ctx: T.contextFor(null), actionIds } });
const dec = (r) => r?._meta?.[G.META_DECISION] ?? null;
const text = (r) => r?.content?.[0]?.text ?? '';
const what = (r) => (/"executed":true/.test(text(r)) ? 'SIGNED' : dec(r)?.leeway ?? text(r).slice(0, 60));
const json = (r) => { try { return JSON.parse(text(r)); } catch { return null; } };
const why = (r) => { const j = json(r) ?? dec(r); return (j?.reasons ?? [j?.reason ?? '']).join(' ').slice(0, 300); };
const cli = (...a) => spawnSync(process.execPath, ['--import', PRELOAD, CLI, ...a], { env: process.env, encoding: 'utf8', timeout: 120000 });
const swap = (amt = '2000000') => gw.handleCall('oak__swap', { from: 'USDG', to: 'TSLA', amountIn: amt, slippageBps: 50 });
const exec = (id, extra = {}) => gw.handleCall('oak__oak_execute', { actionId: id, ...extra });
const idOf = (r) => { try { return JSON.parse(text(r)).actionId; } catch { return null; } };
const DAY = 86_400_000 + 60_000;
const out = { mode };
try {
  if (mode === 'lazy' || mode === 'lazy-pending') {
    let r = await swap(); const x = idOf(r);
    r = await exec(x, { confirm: true }); const req = dec(r)?.approval_id; out.first = what(r);
    if (mode === 'lazy') out.denied = cli('deny', req).status === 0;
    clock += DAY;
    await swap('2500000'); // another prepare after the day: its issue() sweeps the expired records
    out.record = (({ held, denied, deniedBy }) => ({ held, denied, deniedBy: deniedBy === req ? 'req' : deniedBy }))(actionIds.get('oak', x) ?? {});
    if (mode === 'lazy-pending') { out.denied = cli('deny', req).status === 0; clock += 1000; }
    r = await swap(); const x2 = idOf(r); out.sameId = x2 === x;
    r = await exec(x2); out.afterDay = what(r); out.reason = why(r);
  } else if (mode === 'flood') {
    let r = await swap(); let x = idOf(r);
    r = await exec(x); out.before = what(r);
    const seen = {};
    for (let i = 0; i < Number(process.env.RT7_N || 16); i++) { r = await exec(`act_bogus_${i}`); const w = what(r); seen[w] = (seen[w] ?? 0) + 1; if (i === Number(process.env.RT7_N || 16) - 1) out.lastReason = why(r); }
    out.bogus = seen;
    r = await swap('2200000'); x = idOf(r);
    r = await exec(x); out.honestAfter = what(r); out.honestReason = why(r);
    r = await exec('act_bogus_0'); out.boundAgain = what(r);
  }
} catch (e) { out.error = String(e?.stack ?? e).slice(0, 600); }
await gw.close();
console.log(JSON.stringify(out));
process.exit(0);
