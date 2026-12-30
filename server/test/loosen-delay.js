// Delayed loosening (1.15, docs/LOOSEN_DELAY.md, src/ownersafety-core.js, ownerstate.js pendingLoosenings): with
// LEEWAY_LOOSEN_DELAY on, a loosening the owner confirms is in force only after the delay; a tightening applies at once.
// Covered here:
//   1. the setting: parsing and its range, the shortest text, the config file may only lengthen it, the trading
//      template sets 6h (and validates), the recorded bound carries it (`ld`);
//   2. the owner state: `limits.loosenDelaySeconds` is anchored, shortening it is a held loosening (and waits the old
//      delay), the stricter of two states keeps the longer one, a value Leeway never writes is not read, a confirmation
//      of an older version keeps it (keepDelay), Telegram cannot shorten it with an owner key;
//   3. the floors on hand-built records and a hand-built ledger view: before the ETA the state accepted before the
//      change is in force, after it the change; the ETA comes from the ledger clock (a backdated record does not move
//      it earlier), an older version's confirmation is dated by its owner_change_confirmed entry, an undated one holds
//      until cancelled, a later loosening waits for the earlier one, a cancel counts only when it tightens to the floor,
//      identity changes are not delayed;
//   4. in process, on a scratch state folder: decideChange writes owner_loosen_queued first and returns the ETA, the
//      state in force before and after it, cancelLoosening (a tightened record, owner_loosen_cancelled), the next start
//      with the looser settings holds the change again, owner_loosen_applied once;
//   5. the CLI: `owner-key changes` (PENDING), `doctor` (loosen delay, pending loosening), `owner-state cancel`.
// Offline. A scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-loosen-delay-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const HOME = path.join(ROOT, 'home');
for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const BASE_ENV = { HOME, USERPROFILE: HOME, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_OWNER_PUBKEY: KEY, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_LOOSEN_DELAY: '6h' };
Object.assign(process.env, BASE_ENV);

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${typeof extra === 'string' ? extra.slice(0, 600) : JSON.stringify(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };

const D = await import('../src/ownersafety-core.js');
const C = await import('../src/configfile.js');
const O = await import('../src/ownerstate.js');
const P = await import('../src/policy.js');
const OT = await import('../src/ownertrust.js');
const AT = await import('../src/agenttemplates.js');

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
const H = 3600;

// 1. the setting
{
  const p = (v) => D.parseDelay(v);
  check('parseDelay: unset is off and not set; off and 0 are off', !p(undefined).set && p('').seconds === 0 && p('off').set && p('off').seconds === 0 && p('0').seconds === 0 && !p('off').error);
  check('parseDelay: 90m, 6h, 2d', p('90m').seconds === 5400 && p('6h').seconds === 6 * H && p('2d').seconds === 2 * 86400 && p(' 6H ').seconds === 6 * H);
  check('parseDelay: below 1m, above 30d, or not a delay is an error', Boolean(p('30s').error) && Boolean(p('31d').error) && Boolean(p('6').error) && Boolean(p('-1h').error) && Boolean(p('6 hours').error) && Boolean(p('1.5h').error));
  check('formatDelay: the shortest exact text', D.formatDelay(6 * H) === '6h' && D.formatDelay(5400) === '90m' && D.formatDelay(86400) === '1d' && D.formatDelay(0) === 'off');
  check('delayStateInvalid: only whole seconds from 60 to 30 days', !D.delayStateInvalid(60) && !D.delayStateInvalid(30 * 86400) && Boolean(D.delayStateInvalid(59)) && Boolean(D.delayStateInvalid(30 * 86400 + 1)) && Boolean(D.delayStateInvalid('6h')) && Boolean(D.delayStateInvalid(3600.5)) && Boolean(D.delayStateInvalid(null)));
  const m = (env, file) => { const st = C.mergeConfig({ ...env }, file); return st; };
  const env0 = {};
  const s1 = m(env0, { LEEWAY_LOOSEN_DELAY: '6h' });
  check('config file: turning the delay on applies (it only waits longer)', s1.applied.some((x) => (x.key ?? x) === 'LEEWAY_LOOSEN_DELAY'), s1);
  const e2 = { LEEWAY_LOOSEN_DELAY: '6h' }, s2 = C.mergeConfig(e2, { LEEWAY_LOOSEN_DELAY: '1h' });
  check('config file: a shorter delay is ignored, the environment\'s stays', e2.LEEWAY_LOOSEN_DELAY === '6h' && s2.ignored.some((x) => x.key === 'LEEWAY_LOOSEN_DELAY'), s2);
  const e3 = { LEEWAY_LOOSEN_DELAY: '6h' }, s3 = C.mergeConfig(e3, { LEEWAY_LOOSEN_DELAY: 'off' });
  check('config file: "off" over an environment delay is ignored', e3.LEEWAY_LOOSEN_DELAY === '6h' && s3.ignored.some((x) => x.key === 'LEEWAY_LOOSEN_DELAY'), s3);
  const e4 = { LEEWAY_LOOSEN_DELAY: '6h' }; C.mergeConfig(e4, { LEEWAY_LOOSEN_DELAY: '1d' });
  check('config file: a longer delay applies', e4.LEEWAY_LOOSEN_DELAY === '1d', e4);
  const s5 = C.mergeConfig({}, { LEEWAY_LOOSEN_DELAY: '5 hours' });
  check('config file: an invalid delay is an error', s5.errors.some((x) => /LEEWAY_LOOSEN_DELAY/.test(x)), s5.errors);
  check('LEEWAY_LOOSEN_DELAY is a known config key', C.KNOWN_KEYS.has('LEEWAY_LOOSEN_DELAY'));
  const t = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'src', 'agent-templates', 'trading.json'), 'utf8'));
  check('the trading template sets LEEWAY_LOOSEN_DELAY=6h, and validates', t.settings.LEEWAY_LOOSEN_DELAY?.value === '6h' && AT.validateTemplate(t, { name: 'trading' }).length === 0, AT.validateTemplate(t, { name: 'trading' }));
  check('templates: a longer delay is tighter, a shorter one looser', AT.compareSetting('LEEWAY_LOOSEN_DELAY', 6 * H, 86400) === 'tighter' && AT.compareSetting('LEEWAY_LOOSEN_DELAY', 6 * H, H) === 'looser' && AT.compareSetting('LEEWAY_LOOSEN_DELAY', 0, 0) === 'same');
  check('the recorded bound carries the delay (ld) only while it is on', OT.compactBound({ limits: { loosenDelaySeconds: 6 * H } }).ld === 6 * H && !('ld' in OT.compactBound({ limits: {} })) && !('ld' in OT.compactBound({ limits: { loosenDelaySeconds: 'x' } })));
}

// 2. the owner state comparison
const st = (extra = {}, ex = { enabled: false, chains: [] }, owner = { mode: 'key', key: KEY }) => ({ v: 1, owner, telegram: null, limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, requireApproval: true, allowlist: [], denylist: [], counterpartyLimits: {}, newRecipient: 'off', ...extra }, execution: ex });
const S6 = st({ loosenDelaySeconds: 6 * H }), S0 = st();
{
  check('KNOWS names limits.loosenDelaySeconds (and KNOWS_V3 is unchanged)', O.KNOWS.includes('limits.loosenDelaySeconds') && !O.KNOWS_V3.includes('limits.loosenDelaySeconds'));
  check('looser: turning the delay off or shortening it is a loosening; on or longer is not', O.looser(S6, S0).some((i) => /^LEEWAY_LOOSEN_DELAY 6h -> off/.test(i)) && O.looser(S6, st({ loosenDelaySeconds: H })).length === 1 && O.looser(S0, S6).length === 0 && O.looser(S6, st({ loosenDelaySeconds: 86400 })).length === 0, O.looser(S6, S0));
  check('stricterOf keeps the longer delay', O.stricterOf(S6, st({ loosenDelaySeconds: H })).limits.loosenDelaySeconds === 6 * H && O.stricterOf(S0, S6).limits.loosenDelaySeconds === 6 * H && !('loosenDelaySeconds' in O.stricterOf(S0, S0).limits));
  check('invalidSetting: a delay Leeway never writes', O.invalidSetting(st({ loosenDelaySeconds: 5 })) === 'limits.loosenDelaySeconds' && O.invalidSetting(S6) === null);
  check('describe names the delay', /loosen delay 6h/.test(O.describe(S6)) && !/loosen delay/.test(O.describe(S0)));
  check('delayNeedsKey: shortening with an owner key anchored', O.delayNeedsKey(S6, S0) && !O.delayNeedsKey(S0, S6) && !O.delayNeedsKey(st({ loosenDelaySeconds: 6 * H }, undefined, { mode: 'strict', key: null }), S0));
  const kd = O.keepDelay(S6, S0);
  check('keepDelay: a confirmation that cannot show the delay keeps it', kd.state.limits.loosenDelaySeconds === 6 * H && kd.fields.includes('limits.loosenDelaySeconds'));
  check('looserLimits leaves the owner identity out', O.looserLimits(S6, st({ loosenDelaySeconds: 6 * H }, undefined, { mode: 'key', key: 'AAAA' })).length === 0 && O.looserLimits(S6, st({ loosenDelaySeconds: 6 * H, dailyLimitUsd: 100 })).length === 1);
}

// 3. floors on hand-built records
const anchorOf = (s, at = '2026-12-29T00:00:00.000Z') => ({ v: 1, at, kind: 'anchor', state: s, hash: O.stateHash(s) });
const heldRec = (f, s, nonce, at = '2026-12-29T00:02:00.000Z') => ({ v: 1, at, kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(s)), nonce, base: f.head, from: f.acceptedHash, to: O.stateHash(s), state: s, knows: O.KNOWS, items: O.looser(f.accepted, s) });
const conf = (h, at) => ({ v: 1, at, kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, knows: h.knows, shows: O.SHOWS, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(O.changePayload(h, 'confirm', 2)), sig3: sign(O.changePayload(h, 'confirm', 3)), sig4: sign(O.changePayload(h, 'confirm', 4)), sigShows: sign(O.shownPayload(h, 'confirm')) } });
const T0 = Date.parse('2026-12-29T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const L = (queued = {}, confirmed = {}) => ({ queued: new Map(Object.entries(queued)), confirmed: new Map(Object.entries(confirmed)), cancelled: new Map(), applied: new Set() });
const chain = (steps) => {
  // steps: [{state, at, nonce}] confirmed one after another from S6
  const recs = [anchorOf(S6)];
  let f = O.fold(recs);
  const out = [];
  for (const s of steps) {
    const h = heldRec(f, s.state, s.nonce, iso(Date.parse(s.at) - 1000));
    const c = conf(h, s.at);
    recs.push(h, c); f = O.fold(recs);
    out.push({ h, c });
  }
  return { recs, f, out };
};
{
  const RAISE = st({ loosenDelaySeconds: 6 * H, dailyLimitUsd: 100 });
  const { recs, f, out } = chain([{ state: RAISE, at: iso(T0 + 60_000), nonce: 'a'.repeat(16) }]);
  check('fold: the confirmed raise is taken (the owner-state chain is unchanged by the delay)', f.accepted.limits.dailyLimitUsd === 100 && f.ignored.length === 0, f.ignored);
  const q = T0 + 120_000;
  const p0 = O.pendingLoosenings(recs, { now: q + 1000, ledger: L({ ['a'.repeat(16)]: q }) });
  check('pendingLoosenings: one, pending, its ETA the ledger clock at the queued entry plus 6h, its floor the state before it', p0.length === 1 && p0[0].status === 'pending' && p0[0].eta === q + 6 * H * 1000 && p0[0].floor.limits.dailyLimitUsd === 50 && p0[0].change === out[0].h.change && /LEEWAY_DAILY_LIMIT_USD 50 -> 100/.test(p0[0].items.join()), p0);
  const after = O.pendingLoosenings(recs, { now: q + 6 * H * 1000 + 1, ledger: L({ ['a'.repeat(16)]: q }) });
  check('after the ETA it is in force', after[0].status === 'in-force');
  const back = O.pendingLoosenings(recs, { now: q + 1000, ledger: L({ ['a'.repeat(16)]: T0 - 86400_000 }) });
  check('a ledger clock earlier than the record does not move the ETA earlier (the later of the two)', back[0].eta === T0 + 60_000 + 6 * H * 1000, back[0]);
  const older = O.pendingLoosenings(recs, { now: q + 1000, ledger: L({}, { [out[0].h.change]: q + 5000 }) });
  check('an older version\'s confirmation (no queued entry) is dated by its owner_change_confirmed entry', older[0].eta === q + 5000 + 6 * H * 1000 && older[0].status === 'pending', older[0]);
  const both = O.pendingLoosenings(recs, { now: q + 1000, ledger: L({ ['a'.repeat(16)]: q }, { [out[0].h.change]: q + 9000 }) });
  check('with both entries, the later clock counts', both[0].eta === q + 9000 + 6 * H * 1000);
  const none = O.pendingLoosenings(recs, { now: T0 + 400 * 86400_000, ledger: L() });
  check('no ledger entry dates it: undated, the floor holds (even a year later)', none[0].status === 'undated' && none[0].eta === null);
  // a cancel: a tightened record back to the floor
  const s = O.withFloor(f.accepted, none[0].floor);
  const cx = { v: 1, at: iso(T0 + 200_000), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: O.KNOWS, cancels: 'a'.repeat(16), by: 'cli' };
  const fc = O.fold([...recs, cx]);
  check('cancel: the tightened record is taken by the fold', fc.history.at(-1).how === 'tightened' && fc.accepted.limits.dailyLimitUsd === 50, fc.history.at(-1));
  const pc = O.pendingLoosenings([...recs, cx], { now: q + 1000, ledger: L() });
  check('cancel: the undated loosening reads as cancelled', pc[0].status === 'cancelled' && pc[0].cancelled.by === 'cli', pc[0]);
  // a "cancel" that tightens less than the floor cancels nothing
  const s2 = { ...f.accepted, limits: { ...f.accepted.limits, perTxLimitUsd: 20 } };
  const cy = { v: 1, at: iso(T0 + 200_000), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s2), state: s2, knows: O.KNOWS, cancels: 'a'.repeat(16), by: 'agent' };
  const py = O.pendingLoosenings([...recs, cy], { now: q + 1000, ledger: L({ ['a'.repeat(16)]: q }) });
  check('a tightened record naming the change but not back to its floor cancels nothing', py[0].status === 'pending' && !py[0].cancelled, py[0]);
}
{
  // shorten the delay (6h -> 1h, waits 6h), then a raise confirmed right after (would wait 1h): the raise waits the first
  const SHORT = st({ loosenDelaySeconds: H });
  const RAISE = st({ loosenDelaySeconds: H, dailyLimitUsd: 100 });
  const n1 = 'b'.repeat(16), n2 = 'c'.repeat(16);
  const { recs } = chain([{ state: SHORT, at: iso(T0 + 60_000), nonce: n1 }, { state: RAISE, at: iso(T0 + 120_000), nonce: n2 }]);
  const p = O.pendingLoosenings(recs, { now: T0 + 2 * H * 1000, ledger: L({ [n1]: T0 + 60_000, [n2]: T0 + 120_000 }) });
  check('shortening the delay waits the old delay (6h)', p[0].delay === 6 * H && p[0].eta === T0 + 60_000 + 6 * H * 1000 && p[0].status === 'pending', p[0]);
  check('a raise confirmed right after waits the shorter delay but never before the earlier change', p[1].delay === H && p[1].eta === p[0].eta && p[1].status === 'pending', p[1]);
  const eff = p.filter((x) => x.status === 'pending').reduce((s, x) => O.withFloor(s, x.floor), RAISE);
  check('both floors in force: the old limit and the old delay', eff.limits.dailyLimitUsd === 50 && eff.limits.loosenDelaySeconds === 6 * H, eff.limits);
  const undated = O.pendingLoosenings(recs, { now: T0 + 30 * H * 1000, ledger: L({ [n2]: T0 + 120_000 }) });
  check('a later loosening waits behind an earlier undated one (pending, `after` names it)', undated[0].status === 'undated' && undated[1].status === 'pending' && undated[1].after === undated[0].change, undated);
  check('nextLooseningEta skips an ETA in the past (no timer loop)', O.nextLooseningEta({ delayed: undated }, T0 + 30 * H * 1000) === null && O.nextLooseningEta({ delayed: p }, T0 + 2 * H * 1000) === p[0].eta);
}
{
  // an owner-identity change only (a new Telegram chat) waits too (1.15, test/identity-delay.js): recorded without an
  // identity wait in the ledger, it reads as undated; a tightening is not delayed
  const TG = { ...S6, telegram: 'tg:abcdef' };
  const { recs } = chain([{ state: TG, at: iso(T0 + 60_000), nonce: 'd'.repeat(16) }]);
  const idp = O.pendingLoosenings(recs, { now: T0, ledger: L({ ['d'.repeat(16)]: T0 }) });
  check('an identity change recorded without its wait reads as undated (the identity before it stays)', idp.length === 1 && idp[0].identity?.length === 1 && idp[0].status === 'undated', idp);
  const recs0 = [anchorOf(S0)];
  const f0 = O.fold(recs0);
  const RAISE0 = st({ dailyLimitUsd: 100 });
  const h = heldRec(f0, RAISE0, 'e'.repeat(16));
  check('with no delay in force before it, a confirmed raise is not delayed', O.pendingLoosenings([...recs0, h, conf(h, iso(T0 + 60_000))], { now: T0, ledger: L({ ['e'.repeat(16)]: T0 }) }).length === 0);
}

// 4. in process, on the scratch state folder (the default ledger path in the scratch HOME)
{
  const ev0 = O.evaluateOwnerState({ write: true });
  check('the first start anchors the delay (limits.loosenDelaySeconds 6h)', ev0.accepted?.limits?.loosenDelaySeconds === 6 * H && ev0.anchoredNow, ev0.accepted?.limits);
  const f = O.fold(O.readRecords(O.ownerStateFile).records);
  const RAISE = { ...f.accepted, limits: { ...f.accepted.limits, dailyLimitUsd: 100 } };
  const h = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(RAISE)), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to: O.stateHash(RAISE), state: RAISE, knows: O.KNOWS, items: O.looser(f.accepted, RAISE) };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(h) + '\n');
  let refused = null;
  try { O.decideChange(h.change, { signer: 'telegram', by: 'telegram:x' }); } catch (e) { refused = e.message; }
  check('Telegram cannot confirm without the anchored chat (refused, nothing queued)', Boolean(refused) && !P.ledgerOwnerSafety().queued.has(h.nonce), refused);
  const before = Date.now();
  const r = O.decideChange(h.change, { signer: privateKey, by: 'cli' });
  const L1 = P.ledgerOwnerSafety();
  check('decideChange: confirmed and QUEUED, with its ETA (now + 6h)', r.queued && r.queued.status === 'pending' && r.queued.eta >= before + 6 * H * 1000 && r.queued.eta <= Date.now() + 6 * H * 1000 + 1000, r);
  check('decideChange: owner_loosen_queued is in the ledger (dated by the ledger clock)', L1.queued.has(h.nonce) && L1.queued.get(h.nonce) >= before - 1000, [...L1.queued]);
  const entries = fs.readFileSync(path.join(HOME, '.leeway-mcp', 'ledger.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  const qi = entries.findIndex((e) => e.kind === 'owner_loosen_queued'), ci = entries.findIndex((e) => e.kind === 'owner_change_confirmed');
  check('the queued entry is written before the confirmation entry', qi >= 0 && ci > qi, entries.map((e) => e.kind));
  const ev1 = O.evaluateOwnerState({ configuredAs: RAISE });
  check('before the ETA, a start with the raised limit runs with the old one (the floor)', ev1.effective.limits.dailyLimitUsd === 50 && ev1.accepted.limits.dailyLimitUsd === 100 && O.waitingLoosenings(ev1).length === 1, ev1.effective.limits);
  const ev2 = O.evaluateOwnerState({ configuredAs: RAISE, now: r.queued.eta + 1 });
  check('after the ETA, the raise is in force', ev2.effective.limits.dailyLimitUsd === 100 && O.waitingLoosenings(ev2).length === 0 && ev2.delayed[0].status === 'in-force', ev2.effective.limits);
  const ap = O.noteLooseningsApplied(ev2), ap2 = O.noteLooseningsApplied(O.evaluateOwnerState({ configuredAs: RAISE, now: r.queued.eta + 2 }));
  check('owner_loosen_applied is written once', ap.length === 1 && ap2.length === 0 && P.ledgerOwnerSafety().applied.has(h.nonce));
  {
    const TG = await import('../src/telegram.js');
    const m = TG.looseningMessage(ev1.delayed[0]);
    const btn = m.reply_markup.inline_keyboard.flat();
    check('Telegram: the queued card has one Cancel button bound to the change (lx:<change>:<tag>, within 64 bytes)', btn.length === 1 && btn[0].callback_data === `lx:${ev1.delayed[0].change}:${O.looseningTag(ev1.delayed[0])}` && btn[0].callback_data.length <= 64 && /not in force yet/.test(m.text), m);
    const dm = TG.ownerChangeMessage({ change: 'C0123456789ABCDEF', items: ['LEEWAY_LOOSEN_DELAY 6h -> off'], state: S0, delayKey: true });
    check('Telegram: a held change that shortens the delay with an owner key has no Confirm button', !dm.reply_markup.inline_keyboard.flat().some((b) => /^oc:/.test(b.callback_data)) && /only the owner key confirms this/.test(dm.text));
  }
  check('the line names the change, the ETA and how to cancel', /QUEUED \(loosen delay 6h\)/.test(O.pendingLine(ev1.delayed[0])) && /owner-state cancel/.test(O.pendingLine(ev1.delayed[0])));
  // a second raise, then cancel it
  const f2 = O.fold(O.readRecords(O.ownerStateFile).records);
  const RAISE2 = { ...f2.accepted, limits: { ...f2.accepted.limits, perTxLimitUsd: 40 } };
  const h2 = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f2.acceptedHash, O.stateHash(RAISE2)), nonce: crypto.randomBytes(8).toString('hex'), base: f2.head, from: f2.acceptedHash, to: O.stateHash(RAISE2), state: RAISE2, knows: O.KNOWS, items: O.looser(f2.accepted, RAISE2) };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(h2) + '\n');
  const r2 = O.decideChange(h2.change, { signer: privateKey, by: 'cli' });
  check('a second raise is queued too', r2.queued?.status === 'pending');
  const c = O.cancelLoosening(r2.change, { by: 'test' });
  const ev3 = O.evaluateOwnerState({ configuredAs: RAISE2, now: r2.queued.eta + 1 });
  check('cancelLoosening: the state goes back to the floor, even after the ETA', c.change === r2.change && ev3.accepted.limits.perTxLimitUsd === 25 && ev3.effective.limits.perTxLimitUsd === 25 && ev3.delayed.at(-1).status === 'cancelled', ev3.effective.limits);
  check('cancelLoosening: owner_loosen_cancelled is in the ledger', P.ledgerOwnerSafety().cancelled.has(h2.nonce));
  check('the next start with the looser settings holds the change again (a new confirmation and a new wait)', ev3.held.length === 1 && ev3.held[0].items.some((i) => /LEEWAY_PER_TX_LIMIT_USD 25 -> 40/.test(i)), ev3.held);
  let again = null;
  try { O.cancelLoosening(r2.change); } catch (e) { again = e.message; }
  check('a second cancel says it was cancelled already', again === null);
  let late = null;
  try { O.cancelLoosening(r.change, { now: r.queued.eta + 1 }); } catch (e) { late = e.message; }
  check('a loosening already in force cannot be cancelled (set the old value back instead)', /already in force/.test(late ?? ''), late);
}

// 5. the CLI (the same scratch state folder): a third raise queued, then the commands
const cli = (args, env = {}) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...process.env, ...BASE_ENV, ...env }, encoding: 'utf8', timeout: 60000 });
{
  const f3 = O.fold(O.readRecords(O.ownerStateFile).records);
  const RAISE3 = { ...f3.accepted, limits: { ...f3.accepted.limits, microAllowanceUsd: 2 } };
  const h3 = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f3.acceptedHash, O.stateHash(RAISE3)), nonce: crypto.randomBytes(8).toString('hex'), base: f3.head, from: f3.acceptedHash, to: O.stateHash(RAISE3), state: RAISE3, knows: O.KNOWS, items: O.looser(f3.accepted, RAISE3) };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(h3) + '\n');
  const r3 = O.decideChange(h3.change, { signer: privateKey, by: 'cli' });
  const ch = cli(['owner-key', 'changes']);
  check('owner-key changes: a PENDING line with the ETA', ch.status === 0 && new RegExp(`PENDING owner change ${r3.change} confirmed by cli and QUEUED \\(loosen delay 6h\\)`).test(ch.stdout) && /In force at \d{4}-\d\d-\d\d \d\d:\d\d UTC unless cancelled/.test(ch.stdout), ch.stdout.slice(-1200) + ch.stderr.slice(-400));
  const dr = cli(['doctor']);
  const out = dr.stdout + dr.stderr;
  check('doctor: a loosen delay row (6h)', /loosen delay[^\n]*6h: a loosening the owner confirms is in force only that long after it/.test(out), out.slice(0, 3000));
  check('doctor: a pending loosening row naming the change and how to cancel it', new RegExp(`pending loosening ${r3.change}`).test(out) && /owner-state cancel/.test(out), out.slice(-3000));
  check('doctor: no server start recorded the delay in the ledger yet: a warning row (the Firewall-only gap)', /no server start recorded it in the ledger yet/.test(out), out.slice(-2000));
  const usage = cli(['owner-state', 'cancel']);
  check('owner-state cancel with no id: usage, exit 1', usage.status !== 0 && /usage: leeway-mcp owner-state cancel <change id>/.test(usage.stderr), usage.stderr);
  const cx = cli(['owner-state', 'cancel', r3.change]);
  check('owner-state cancel <id>: cancelled, no passphrase', cx.status === 0 && new RegExp(`Cancelled: owner change ${r3.change} was cancelled`).test(cx.stdout), cx.stdout + cx.stderr);
  const ch2 = cli(['owner-key', 'changes']);
  check('owner-key changes: the cancelled change is no longer PENDING (the first raise, still waiting in real time, is)', ch2.status === 0 && !new RegExp(`PENDING owner change ${r3.change}`).test(ch2.stdout) && /PENDING owner change/.test(ch2.stdout), ch2.stdout.slice(-800));
  const unknown = cli(['owner-state', 'cancel', 'CFFFFFFFF']);
  check('owner-state cancel of an unknown id: exit 1, nothing queued', unknown.status !== 0 && /no (queued )?loosening/.test(unknown.stderr), unknown.stderr);
  // a server started with the raised limit (the first raise, still waiting): it says so, runs with the floor, and records
  // the limits in force with the delay (so the doctor warning about the Firewall-only gap goes)
  const srv = await new Promise((resolve) => {
    const p = spawn(process.execPath, [SERVER, 'stdio'], { env: { ...process.env, ...BASE_ENV, LEEWAY_DAILY_LIMIT_USD: '100' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    const done = () => { clearTimeout(t); try { p.kill(); } catch { /* gone */ } resolve(err); };
    const t = setTimeout(done, 20000);
    p.stderr.on('data', (d) => { err += d; if (/QUEUED/.test(err) && /ready|listening|stdio/i.test(err)) setTimeout(done, 1500); });
    p.on('exit', () => { clearTimeout(t); resolve(err); });
  });
  check('a server start says the queued loosening (WARNING ... QUEUED, the ETA)', /WARNING: owner change C[0-9A-F]+ confirmed by cli and QUEUED \(loosen delay 6h\): LEEWAY_DAILY_LIMIT_USD 50 -> 100\. In force at/.test(srv) && !/refusing to start/.test(srv), srv.slice(-1500));
  const dr2 = cli(['doctor']);
  check('after a server start, the ledger records the delay in the limits bound (no Firewall-only gap warning)', !/no server start recorded it in the ledger yet/.test(dr2.stdout + dr2.stderr) && P.ledgerOwnerTrust().bounds.some((b) => b.ld === 6 * H && b.l?.dailyLimitUsd === 50), P.ledgerOwnerTrust().bounds);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
