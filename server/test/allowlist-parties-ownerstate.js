// LEEWAY_ALLOWLIST_PARTIES in the owner state (1.11, ownerstate.js FLAGS): turning it off is a held loosening, turning it
// on a free tightening, and every record an older version writes or signs keeps it on. Pure folds over hand-built records
// with a throwaway ed25519 owner key, then the same records folded by an older version (LEEWAY_TEST_OLDER_110: a folder
// with a 1.10 server's src/ and node_modules; skipped without), which must take the same records, end on the same owner
// state head, and carry the setting (it does not enforce it) instead of dropping it. Offline, scratch HOME.
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ap-ownerstate-'));
for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const OLDER = process.env.LEEWAY_TEST_OLDER_110 || null;
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, { HOME: ROOT, USERPROFILE: ROOT, APPDATA: path.join(ROOT, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(ROOT, 'AppData', 'Local'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off' });
const O = await import(pathToFileURL(path.resolve('src', 'ownerstate.js')).href);
const T = await import(pathToFileURL(path.resolve('src', 'ownertrust.js')).href);
const OO = OLDER ? await import(pathToFileURL(path.join(OLDER, 'src', 'ownerstate.js')).href) : null;

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
const LEGACY = ['limits.reservationTtlSeconds'];
const ITEM = 'LEEWAY_ALLOWLIST_PARTIES on -> off';

// a state: the daily limit, and the switch on (the field present) or off (absent)
const st = (daily, ap, extra = {}) => ({ v: 1, owner: { mode: 'key', key }, telegram: null, limits: { dailyLimitUsd: daily, perTxLimitUsd: 25, requireApproval: true, allowlist: ['0x' + 'aa'.repeat(20)], denylist: [], counterpartyLimits: {}, newRecipient: 'off', ...(ap && { allowlistParties: true }), ...extra }, execution: { enabled: false, chains: [] } });
const ON = st(50, true), OFF = st(50, false);

// 1. looser / stricterOf / flagOn
check('looser: on -> off is a loosening, named exactly', JSON.stringify(O.looser(ON, OFF)) === JSON.stringify([ITEM]), O.looser(ON, OFF));
check('looser: off -> on is a tightening (nothing to confirm), on -> on nothing', O.looser(OFF, ON).length === 0 && O.looser(ON, ON).length === 0);
check('looser: a value Leeway never writes reads as on (never looser than on); false reads as off', O.looser(ON, st(50, false, { allowlistParties: 'yes' })).length === 0 && JSON.stringify(O.looser(ON, st(50, false, { allowlistParties: false }))) === JSON.stringify([ITEM]));
check('stricterOf: on wins either way; off and off leave the field out', O.stricterOf(ON, OFF).limits.allowlistParties === true && O.stricterOf(OFF, ON).limits.allowlistParties === true && !('allowlistParties' in O.stricterOf(OFF, OFF).limits));
check('no record is set aside for the value of the switch (older versions take the same records)', O.invalidSetting(st(50, false, { allowlistParties: 'x' })) === null && O.invalidSetting(ON) === null);
check('KNOWS names the switch; the payload versions: v2 without `knows`, v3 the 1.6.0-1.10 fields, v4 all of them', O.KNOWS.includes('limits.allowlistParties') && O.KNOWS.includes('limits.reservationTtlSeconds') && JSON.stringify(O.changePayload({ knows: O.KNOWS }, 'confirm', 3).knows) === JSON.stringify(LEGACY) && O.changePayload({ knows: O.KNOWS }, 'confirm', 4).knows.length === O.KNOWS.length && O.changePayload({}).v === 2 && O.changePayload({ knows: O.KNOWS }).v === 3);
check('the probation bound records the switch only when on (compactBound)', T.compactBound(ON).ap === true && !('ap' in T.compactBound(OFF)));

// 2. folds
const anchorOf = (s) => ({ v: 1, at: '2026-12-25T00:00:00Z', kind: 'anchor', state: s, hash: O.stateHash(s) });
const rec = (kind, from, s, knows, extra = {}) => ({ v: 1, at: '2026-12-25T00:01:00Z', kind, from, to: O.stateHash(s), state: s, ...(knows && { knows }), ...extra });
const heldRec = (f, s, nonce, knows = O.KNOWS) => ({ v: 1, at: '2026-12-25T00:02:00Z', kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(s)), nonce, base: f.head, from: f.acceptedHash, to: O.stateHash(s), state: s, knows, items: O.looser(f.accepted, s) });
// a decision as this version writes it (decideChange: sig v2, sig3 over the fields 1.6.0-1.10 know, sig4 over all, sigShows)
const conf111 = (h, decision = 'confirm') => ({ v: 1, at: '2026-12-25T00:03:00Z', kind: decision === 'confirm' ? 'confirmed' : 'rejected', change: h.change, nonce: h.nonce, from: h.from, to: h.to, ...(decision === 'confirm' && { state: h.state }), knows: h.knows, shows: O.SHOWS, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(O.changePayload(h, decision, 2)), sig3: sign(O.changePayload(h, decision, 3)), sig4: sign(O.changePayload(h, decision, 4)), sigShows: sign(O.shownPayload(h, decision)) } });
// a decision as 1.6.0 to 1.10 write it on that held record: `knows` as their KNOWS reads it, sig3 over those
const conf110 = (h, decision = 'confirm') => { const v = { ...h, knows: LEGACY }; return { v: 1, at: '2026-12-25T00:03:00Z', kind: decision === 'confirm' ? 'confirmed' : 'rejected', change: h.change, nonce: h.nonce, from: h.from, to: h.to, ...(decision === 'confirm' && { state: h.state }), knows: LEGACY, shows: O.SHOWS, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(O.changePayload(v, decision, 2)), sig3: sign(O.changePayload(v, decision, 3)), sigShows: sign(O.shownPayload(v, decision)) } }; };
const ap = (f) => O.flagOn(f.accepted?.limits, 'allowlistParties');
const corpus = {};

{
  const a = anchorOf(OFF), f0 = O.fold([a]);
  const t = rec('tightened', f0.acceptedHash, ON, O.KNOWS);
  const f = O.fold([a, t]);
  check('fold: a tightening that turns it on is taken (no owner key needed)', f.ignored.length === 0 && ap(f), f.ignored);
  corpus['off, then on (tightened, 1.11)'] = [a, t];
}
{
  const a = anchorOf(ON), f0 = O.fold([a]);
  const t = rec('tightened', f0.acceptedHash, OFF, O.KNOWS);
  const f = O.fold([a, t]);
  check('fold: a "tightened" record that turns it off is not taken (it is a loosening)', f.ignored.length === 1 && ap(f), f.ignored.map((x) => x.why));
  // a record of 1.6.0-1.10 (its `knows` without the switch) or of 1.5.x (no `knows`) that lacks the field: inherited, stays on
  const t10 = rec('tightened', f0.acceptedHash, st(40, false), LEGACY);
  const f10 = O.fold([a, t10]);
  check('fold: a 1.10 record (lowers the daily limit, no switch field) is taken and the switch stays on (inherited)', f10.ignored.length === 0 && ap(f10) && f10.accepted.limits.dailyLimitUsd === 40 && /kept: limits\.allowlistParties/.test(f10.history.at(-1).how), f10.history.at(-1));
  const t5 = rec('tightened', f0.acceptedHash, st(40, false));
  const f5 = O.fold([a, t5]);
  check('fold: a 1.5.x record (no `knows`) is taken and the switch stays on', f5.ignored.length === 0 && ap(f5) && f5.accepted.limits.dailyLimitUsd === 40);
  corpus['on, then a 1.10 tightening without the field'] = [a, t10];
  // an older version started while the switch was on (its record keeps it only as this version reads it): said once
  check('older start: the head an older version recorded while the switch was on is reported (olderUnenforcedAt)', O.olderUnenforcedAt(f10) === t10.at && /does not enforce it/.test(O.olderUnenforcedText(t10.at)), O.olderUnenforcedAt(f10));
  const again = rec('tightened', f10.acceptedHash, st(40, true), O.KNOWS, { at: '2026-12-25T00:05:00Z' });
  const fa = O.fold([a, t10, again]);
  // N4 (red team round 2): a record anything running as this OS user can append (a tightening needs no proof), shaped as
  // this version writes it, does not hide the older start (the whole history is read, not only its head)
  check('older start (N4): an unsigned record of this version after it (switch on) does not hide it', fa.ignored.length === 0 && ap(fa) && O.olderUnenforcedAt(fa) === t10.at, { ignored: fa.ignored.map((x) => x.why), at: O.olderUnenforcedAt(fa) });
  const more = rec('tightened', fa.acceptedHash, st(30, true), O.KNOWS, { at: '2026-12-25T00:06:00Z' });
  check('older start (N4): ... nor do several of them', O.olderUnenforcedAt(O.fold([a, t10, again, more])) === t10.at);
  // a change the owner confirms on this version with the owner key clears it (a record only the owner can make)
  const hc = heldRec(fa, st(60, true), '00000000000000a1');
  const fc = O.fold([a, t10, again, hc, conf111(hc)]);
  check('older start (N4): a change confirmed on this version with the owner key after it clears it', fc.ignored.length === 0 && fc.accepted.limits.dailyLimitUsd === 60 && /^confirmed \(owner key\)/.test(fc.history.at(-1).how) && O.olderUnenforcedAt(fc) === null, { ignored: fc.ignored.map((x) => x.why), how: fc.history.at(-1)?.how, at: O.olderUnenforcedAt(fc) });
  // ... but a confirmation an older version signs is an older version running: it is reported (its time)
  const ho = heldRec(f10, st(60, false), '00000000000000a2', LEGACY);
  const fo = O.fold([a, t10, ho, conf110(ho)]);
  check('older start (N4): a confirmation signed by an older version while the switch was on is reported, not a clearing', fo.ignored.length === 0 && /read as an older version/.test(fo.history.at(-1).how) && O.olderUnenforcedAt(fo) === fo.history.at(-1).at, { ignored: fo.ignored.map((x) => x.why), how: fo.history.at(-1)?.how, at: O.olderUnenforcedAt(fo) });
  // with LEEWAY_UNKEYED_OWNER=agent-can-approve no owner proof exists: the next record of this version clears it
  const optOut = (x) => ({ ...x, owner: { mode: 'opt-out', key: null } });
  const ao = anchorOf(optOut(ON)), t10o = rec('tightened', O.fold([ao]).acceptedHash, optOut(st(40, false)), LEGACY);
  const f10o = O.fold([ao, t10o]);
  const againO = rec('tightened', f10o.acceptedHash, optOut(st(40, true)), O.KNOWS, { at: '2026-12-25T00:05:00Z' });
  check('older start (N4): with no owner proof possible (opt-out), it is reported, and the next record of this version clears it', O.olderUnenforcedAt(f10o) === t10o.at && O.olderUnenforcedAt(O.fold([ao, t10o, againO])) === null, { a: O.olderUnenforcedAt(f10o), b: O.olderUnenforcedAt(O.fold([ao, t10o, againO])), ignored: O.fold([ao, t10o, againO]).ignored.map((x) => x.why) });
  const aOff = anchorOf(OFF), tOff = rec('tightened', O.fold([aOff]).acceptedHash, st(40, false), LEGACY);
  check('older start: an older record while the switch was off is not reported (nothing was kept)', O.olderUnenforcedAt(O.fold([aOff, tOff])) === null);
  check('describe: the "in force" line names the switch when on, and only then', /allowlist parties on/.test(O.describe(ON)) && !/allowlist parties/.test(O.describe(OFF)), [O.describe(ON), O.describe(OFF)]);
  corpus['on, then a 1.5.x tightening without the field'] = [a, t5];
}
{
  // a held change that turns it off and raises the daily limit, then each kind of decision
  const a = anchorOf(ON), f0 = O.fold([a]);
  const h = heldRec(f0, st(100, false), '00112233445566aa');
  const fh = O.fold([a, h]);
  check('fold: the held change waits at the head; the state in force keeps the switch on', fh.held.size === 1 && ap(fh) && fh.accepted.limits.dailyLimitUsd === 50);
  const c11 = conf111(h), f11 = O.fold([a, h, c11]);
  check('fold: confirmed by this version (v4 over the switch): off and $100 apply', f11.ignored.length === 0 && !ap(f11) && f11.accepted.limits.dailyLimitUsd === 100, f11.ignored.map((x) => x.why));
  const c10 = conf110(h), f10 = O.fold([a, h, c10]);
  check('fold: confirmed by 1.10 (sig3 over the fields it knows): taken, $100 applies, the switch stays on (1.10 cannot show it)', f10.ignored.length === 0 && ap(f10) && f10.accepted.limits.dailyLimitUsd === 100 && /kept: limits\.allowlistParties/.test(f10.history.at(-1).how), f10.history.at(-1));
  check('... both decisions move the owner state to the same hash (the held record\'s `to`)', f10.acceptedHash === f11.acceptedHash && f10.acceptedHash === h.to);
  const strip = { ...c11, proof: { ...c11.proof, sig4: undefined } }, fs1 = O.fold([a, h, strip]);
  check('fold: a 1.11 decision with sig4 stripped: read with the fields sig3 binds, the switch stays on', fs1.ignored.length === 0 && ap(fs1) && fs1.accepted.limits.dailyLimitUsd === 100);
  const forged = { ...c11, proof: { ...c11.proof, sig4: sign({ ...O.changePayload(h, 'confirm', 4), nonce: 'ffffffffffffffff' }), sig3: undefined } }, ff = O.fold([a, h, forged]);
  check('fold: a decision whose only `knows` signature is over another payload decides nothing', ff.ignored.length === 1 && ap(ff) && ff.accepted.limits.dailyLimitUsd === 50, ff.ignored.map((x) => x.why));
  const widened = { ...c10, knows: O.KNOWS }, fw = O.fold([a, h, widened]);
  check('fold: a 1.10 decision whose `knows` was widened to name the switch (no sig4): the switch stays on', fw.ignored.length === 0 && ap(fw));
  const rj = O.fold([a, h, conf110(h, 'reject')]), rj11 = O.fold([a, h, conf111(h, 'reject')]);
  check('fold: a rejection by 1.10 or by this version counts', rj.rejected.size === 1 && rj11.rejected.size === 1);
  corpus['held off, confirmed by 1.11'] = [a, h, c11];
  corpus['held off, confirmed by 1.10'] = [a, h, c10];
  corpus['held off, confirmed by 1.11 with sig4 stripped'] = [a, h, strip];
  corpus['held off, rejected by 1.10'] = [a, h, conf110(h, 'reject')];
  corpus['held off, rejected by 1.11'] = [a, h, conf111(h, 'reject')];
  corpus['held off, withdrawn'] = [a, h, { v: 1, at: 'w', kind: 'withdrawn', change: h.change, nonce: h.nonce, base: h.base }];
}
{
  // a held change of something else (the daily limit) while the switch is on, confirmed by 1.10: the switch stays on
  const a = anchorOf(ON), f0 = O.fold([a]);
  const h = heldRec(f0, st(100, true), '00112233445566bb');
  const f = O.fold([a, h, conf110(h)]);
  check('fold: another change confirmed by 1.10 while the switch is on: the switch stays on', f.ignored.length === 0 && ap(f) && f.accepted.limits.dailyLimitUsd === 100);
  corpus['on, a daily limit raise confirmed by 1.10'] = [a, h, conf110(h)];
  corpus['on, a daily limit raise confirmed by 1.11'] = [a, h, conf111(h)];
}
{
  // the opt-out anchored (nothing is protected): turning it off is recorded without confirmation
  const s = (apOn) => ({ ...st(50, apOn), owner: { mode: 'opt-out', key: null } });
  const a = anchorOf(s(true)), f0 = O.fold([a]);
  const u = rec('unprotected', f0.acceptedHash, s(false), O.KNOWS);
  const f = O.fold([a, u]);
  check('fold: with the opt-out anchored, turning it off is an unprotected change (applied, loudly)', f.ignored.length === 0 && !ap(f));
  corpus['opt-out, turned off (unprotected)'] = [a, u];
}

// 3. an older version (1.10) reading these records: the same records taken, the same head, the switch carried
if (!OO) console.log('- older version not given (LEEWAY_TEST_OLDER_110): the cross-version folds are skipped');
else {
  const v = `older ${JSON.parse(fs.readFileSync(path.join(OLDER, 'package.json'), 'utf8')).version}`;
  check(`${v} found, without the switch (its KNOWS has the TTL only)`, JSON.stringify(OO.KNOWS) === JSON.stringify(LEGACY), OO.KNOWS);
  for (const [name, recs] of Object.entries(corpus)) {
    const n = O.fold(recs), o = OO.fold(recs);
    check(`${v} and this version on "${name}": same records taken, same head`, n.head === o.head && n.ignored.length === o.ignored.length && n.rejected.size === o.rejected.size, { n: n.ignored.map((x) => x.why), o: o.ignored.map((x) => x.why) });
    // the older version does not enforce the switch, but carries it in the state it accepted (never off where this version
    // reads on), so its records never drop it from the chain; where this version turned it off with a decision the older
    // one cannot read in full, the older one keeps it on
    check(`${v} on "${name}": the switch is carried (on wherever this version reads on)`, !ap(n) || O.flagOn(o.accepted.limits, 'allowlistParties'), o.accepted.limits);
  }
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
