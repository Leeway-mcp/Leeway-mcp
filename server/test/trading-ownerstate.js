// The trading limits in the owner state (1.14, review 1.14 F2; ownerstate.js `limits.trading`, trading-core.js): removing
// or loosening one is a held loosening, setting or tightening one is free, and a record or a confirmation an older version
// writes never loosens them. Pure folds over hand-built records with a throwaway ed25519 owner key, then the state in force
// (applyTradingState). With LEEWAY_TEST_OLDER_112 (a 1.12 server folder with src/ and node_modules; skipped without) the
// same records are folded by 1.12 too, which must take the same records and end on the same owner state head (it does
// not know the field and carries it). Offline, scratch HOME.
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-trading-ownerstate-'));
for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const OLDER = process.env.LEEWAY_TEST_OLDER_112 || null;
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
// this process's own trading settings (what applyTradingState is never looser than)
Object.assign(process.env, { HOME: ROOT, USERPROFILE: ROOT, APPDATA: path.join(ROOT, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(ROOT, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_LEDGER_LOG: path.join(ROOT, 'ledger.jsonl'), LEEWAY_LEDGER: path.join(ROOT, 'ledger.json'), LEEWAY_TRADE_MAX_LOSS_PCT: '10' });
const O = await import(pathToFileURL(path.resolve('src', 'ownerstate.js')).href);
const OO = OLDER ? await import(pathToFileURL(path.join(OLDER, 'src', 'ownerstate.js')).href) : null;
const corpus = {};
const foldC = (name, records, opts) => { corpus[name] = [records, opts]; return O.fold(records, opts); };
const TR = await import(pathToFileURL(path.resolve('src', 'trading.js')).href);

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
const LEGACY = ['limits.reservationTtlSeconds'];
// what 1.12 names in `knows` (its KNOWS): no limits.trading
const KNOWS112 = O.KNOWS.filter((k) => k !== 'limits.trading');
const K = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', R2 = '0x2626664c2603336e57b271c5c0b26f421741e481';
const TRADE = { routers: `base:${K}`, tokens: 'base:native=50', maxLossPct: 3, dailyLossUsd: 10 };
const st = (trading, extra = {}) => ({ v: 1, owner: { mode: 'key', key }, telegram: null, limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, requireApproval: true, allowlist: [], denylist: [], counterpartyLimits: {}, newRecipient: 'off', ...(trading && { trading }), ...extra }, execution: { enabled: false, chains: [] } });
const ON = st(TRADE), OFF = st(null);

// 1. the comparison
check('KNOWS names limits.trading', O.KNOWS.includes('limits.trading'));
check('looser: removing them is a loosening, one item per setting', O.looser(ON, OFF).length === 4 && O.looser(ON, OFF).every((i) => /^LEEWAY_TRADE_/.test(i)), O.looser(ON, OFF));
check('looser: setting them is a tightening (nothing to confirm)', O.looser(OFF, ON).length === 0 && O.looser(ON, ON).length === 0);
check('looser: a router added, a cap raised, a loss limit raised are loosenings', O.looser(ON, st({ ...TRADE, routers: `base:${K},base:${R2}` })).length === 1 && O.looser(ON, st({ ...TRADE, tokens: 'base:native=60' })).length === 1 && O.looser(ON, st({ ...TRADE, maxLossPct: 5 })).length === 1 && O.looser(ON, st({ ...TRADE, dailyLossUsd: 20 })).length === 1);
check('looser: a router removed, a cap lowered, a loss limit lowered are tightenings', O.looser(ON, st({ ...TRADE, routers: 'none' })).length === 0 && O.looser(ON, st({ ...TRADE, tokens: 'base:native=40' })).length === 0 && O.looser(ON, st({ ...TRADE, maxLossPct: 1, dailyLossUsd: 5 })).length === 0);
const sx = O.stricterOf(ON, st({ routers: `base:${K},base:${R2}`, tokens: 'base:native=20,base:*=5', maxLossPct: 5 }));
check('stricterOf: the stricter of each part (routers intersected, the lower cap per token: a default only one side has is 0 in the other, the lower loss limits, a limit one side lacks kept)', sx.limits.trading.routers === `base:${K}` && sx.limits.trading.tokens === 'base:*=0,base:native=20' && sx.limits.trading.maxLossPct === 3 && sx.limits.trading.dailyLossUsd === 10, sx.limits.trading);
check('invalidSetting: an anchor with a trading value Leeway never writes is invalid', O.invalidSetting(st({ routers: 'not-a-list' })) === 'limits.trading' && O.invalidSetting(st({ maxLossPct: -1 })) === 'limits.trading' && O.invalidSetting(st({})) === 'limits.trading' && O.invalidSetting(ON) === null);
check('describe: the "in force" line names the trading limits when set', /trading limits on/.test(O.describe(ON)) && !/trading limits/.test(O.describe(OFF)));

// 2. folds
const anchorOf = (s) => ({ v: 1, at: '2026-12-29T00:00:00Z', kind: 'anchor', state: s, hash: O.stateHash(s) });
const rec = (kind, from, s, knows, extra = {}) => ({ v: 1, at: '2026-12-29T00:01:00Z', kind, from, to: O.stateHash(s), state: s, ...(knows && { knows }), ...extra });
const heldRec = (f, s, nonce, knows = O.KNOWS) => ({ v: 1, at: '2026-12-29T00:02:00Z', kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(s)), nonce, base: f.head, from: f.acceptedHash, to: O.stateHash(s), state: s, knows, items: O.looser(f.accepted, s) });
// a decision as this version writes it (sig v2, sig3 over the legacy fields, sig4 over all of `knows`, sigShows)
const confNow = (h, via = 'owner') => ({ v: 1, at: '2026-12-29T00:03:00Z', kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, knows: h.knows, shows: O.SHOWS, via, by: 'cli', proof: { via, sig: sign(O.changePayload(h, 'confirm', 2)), sig3: sign(O.changePayload(h, 'confirm', 3)), sig4: sign(O.changePayload(h, 'confirm', 4)), sigShows: sign(O.shownPayload(h, 'confirm')) } });
// a decision as 1.12 writes it on the same held record: `knows` as its KNOWS reads it (no limits.trading), v4 over that
const conf112 = (h) => { const v = { ...h, knows: h.knows.filter((k) => KNOWS112.includes(k)) }; return { v: 1, at: '2026-12-29T00:03:00Z', kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, knows: v.knows, shows: O.SHOWS, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(O.changePayload(v, 'confirm', 2)), sig3: sign(O.changePayload(v, 'confirm', 3)), sig4: sign(O.changePayload(v, 'confirm', 4)), sigShows: sign(O.shownPayload(v, 'confirm')) } }; };
const tr = (f) => f.accepted?.limits?.trading ?? null;
{
  const a = anchorOf(OFF), f0 = foldC('c1', [a]);
  const f = foldC('c2', [a, rec('tightened', f0.acceptedHash, ON, O.KNOWS)]);
  check('fold: a tightening that sets them is taken (no owner key needed)', f.ignored.length === 0 && canonical(tr(f)) === canonical(TRADE), f.ignored);
}
{
  const a = anchorOf(ON), f0 = foldC('c3', [a]);
  // (not in the parity corpus: no Leeway writes such a record, and 1.12, which does not know the field, takes it. A forged
  // "tightened" loosening splits the heads of the two versions, which fails closed (the starts warn), as for the circuit
  // breaker and the 1.11 switches: ownerstate.js decisionKnows, "Known, and kept as it is")
  const f = O.fold([a, rec('tightened', f0.acceptedHash, OFF, O.KNOWS)]);
  check('fold: a "tightened" record of this version that removes them is not taken (a loosening)', f.ignored.length === 1 && canonical(tr(f)) === canonical(TRADE), f.ignored.map((x) => x.why));
  const fw = O.fold([a, rec('tightened', f0.acceptedHash, st({ ...TRADE, maxLossPct: 50 }), O.KNOWS)]);
  check('fold: a "tightened" record that raises the loss cap is not taken', fw.ignored.length === 1 && tr(fw).maxLossPct === 3);
  const t12 = rec('tightened', f0.acceptedHash, st(null, { dailyLimitUsd: 40 }), KNOWS112);
  const f12 = foldC('c6', [a, t12]);
  check('fold: a 1.12 record (lowers the daily limit, no trading field) is taken and the trading limits stay (inherited)', f12.ignored.length === 0 && canonical(tr(f12)) === canonical(TRADE) && f12.accepted.limits.dailyLimitUsd === 40 && /kept: limits\.trading/.test(f12.history.at(-1).how), f12.history.at(-1));
  const t5 = rec('tightened', f0.acceptedHash, st(null, { dailyLimitUsd: 40 }));
  check('fold: a 1.5.x record (no `knows`) is taken and the trading limits stay', canonical(tr(foldC('c7', [a, t5]))) === canonical(TRADE));
  const bad = rec('tightened', f0.acceptedHash, st({ routers: 'garbage' }, { dailyLimitUsd: 40 }), O.KNOWS);
  const fb = foldC('c8', [a, bad]);
  check('fold: a record with a trading value Leeway never writes is taken (older versions take it), read with the trading limits in force', fb.ignored.length === 0 && canonical(tr(fb)) === canonical(TRADE) && fb.accepted.limits.dailyLimitUsd === 40 && /trading limits value Leeway never writes/.test(fb.history.at(-1).how), fb.history.at(-1));
}
{
  const a = anchorOf(ON), f0 = foldC('c9', [a]);
  const h = heldRec(f0, st(null, { dailyLimitUsd: 100 }), '00112233445566bb');
  const fh = foldC('c10', [a, h]);
  check('fold: the held removal waits; the state in force keeps the trading limits', fh.held.size === 1 && canonical(tr(fh)) === canonical(TRADE) && h.items.some((i) => /^LEEWAY_TRADE_ROUTERS/.test(i)), h.items);
  const fc = foldC('c11', [a, h, confNow(h)]);
  check('fold: confirmed by this version with the owner key (v4 over limits.trading): removed, $100 applies', fc.ignored.length === 0 && tr(fc) === null && fc.accepted.limits.dailyLimitUsd === 100, fc.ignored.map((x) => x.why));
  const f12 = foldC('c12', [a, h, conf112(h)]);
  check('fold: confirmed by 1.12 (its proof does not bind limits.trading): taken, $100 applies, the trading limits stay', f12.ignored.length === 0 && canonical(tr(f12)) === canonical(TRADE) && f12.accepted.limits.dailyLimitUsd === 100 && /kept: limits\.trading/.test(f12.history.at(-1).how), f12.history.at(-1));
  check('... both move the owner state to the held record\'s hash (one head for every version)', fc.acceptedHash === h.to && f12.acceptedHash === h.to);
  const hl = heldRec(f0, st({ ...TRADE, maxLossPct: 20 }), '00112233445566cc');
  const fl = foldC('c13', [a, hl, conf112(hl)]);
  check('fold: a raised loss cap confirmed by 1.12 is kept at the anchored one', tr(fl)?.maxLossPct === 3, tr(fl));
}
{
  // the Telegram owner chat while an owner key is anchored: never loosens them (the bot token is in the MCP client config)
  const tg = 'a'.repeat(32);
  const a = anchorOf({ ...ON, telegram: tg }), f0 = foldC('c14', [a], { tgNow: tg });
  const h = heldRec(f0, { ...st(null), telegram: tg }, '00112233445566dd');
  const v = foldC('c15', [a, h], { tgNow: tg });
  check('a held loosening of them with an owner key is marked for the owner key only', O.tradingNeedsKey(v.accepted, h.state) === true && O.tradingNeedsKey(f0.accepted, st({ ...TRADE, maxLossPct: 1 })) === false);
  check('keepTrading: the stricter of the anchored and the confirmed trading limits', canonical(O.keepTrading(ON, OFF).state.limits.trading) === canonical(TRADE) && O.keepTrading(ON, st({ ...TRADE, maxLossPct: 1 })).fields.length === 0);
}

// 3. the state in force (applyTradingState): never looser than this process's own settings, nor than the anchored ones
let cfg = TR.applyTradingState(TRADE);
check('applyTradingState: the anchored limits are in force (stricter than this process\'s 10% loss cap)', cfg.active && cfg.maxLossPct === 3 && cfg.dailyLossUsd === 10 && TR.routerListed(cfg.routers, 'base', K) && !TR.routerListed(cfg.routers, 'base', R2), TR.tradingSummary(cfg));
cfg = TR.applyTradingState({ maxLossPct: 50 });
check('applyTradingState: an anchored looser value never loosens this process\'s own setting', cfg.maxLossPct === 10 && cfg.routers.all, TR.tradingSummary(cfg));
cfg = TR.applyTradingState(null);
check('applyTradingState: none anchored: this process\'s own settings', cfg.maxLossPct === 10 && cfg.dailyLossUsd == null);

// review 1.14 round 2 R2-1: the ledger bound (owner_limits_recorded) carries the trading limits as `tr`, only when set
// and well formed, so a state anchored after an owner-state reset keeps them (the e2e is in trading-limits.js)
{
  const OT = await import(pathToFileURL(path.resolve('src', 'ownertrust.js')).href);
  const tr = { routers: `base:${K}`, maxLossPct: 3 };
  const b = OT.compactBound({ limits: { dailyLimitUsd: 5, trading: tr }, execution: { enabled: false, chains: [] } });
  check('ledger bound: the trading limits in force are recorded as `tr`', JSON.stringify(b.tr) === JSON.stringify(tr), b);
  check('ledger bound: none set: no `tr` (the entry reads as before)', !('tr' in OT.compactBound({ limits: { dailyLimitUsd: 5 } })));
  check('ledger bound: a malformed trading value is not recorded', !('tr' in OT.compactBound({ limits: { trading: { routers: 'not a list' } } })) && !('tr' in OT.compactBound({ limits: { trading: { maxLossPct: -1 } } })));
}

// 4. parity with 1.12 (LEEWAY_TEST_OLDER_112): every corpus fold takes the same records and ends on the same head
if (OO) {
  let same = 0;
  const diff = [];
  for (const [name, [records, opts]] of Object.entries(corpus)) {
    const a = O.fold(records, opts), b = OO.fold(records, opts);
    if (a.head === b.head && a.acceptedHash === b.acceptedHash && a.ignored.length === b.ignored.length) same++; else diff.push({ name, a: [a.head?.slice?.(0, 12), a.ignored.length], b: [b.head?.slice?.(0, 12), b.ignored.length] });
  }
  check(`parity with 1.12: all ${Object.keys(corpus).length} corpus folds take the same records and end on the same head`, diff.length === 0 && same > 0, diff);
} else console.log('(parity with 1.12 skipped: set LEEWAY_TEST_OLDER_112)');

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* scratch */ }
if (failed) process.exit(1);
