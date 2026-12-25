// LEEWAY_ALLOWLIST_PARTIES in the owner state (1.11, ownerstate.js FLAGS): turning it off is a held loosening, turning it
// on a free tightening, and every record an older version writes or signs keeps it on. Pure folds over hand-built records
// with a throwaway ed25519 owner key, then the same records folded by an older version (LEEWAY_TEST_OLDER_110: a folder
// with a 1.10 server's src/ and node_modules; skipped without), which must take the same records, end on the same owner
// state head, and carry the setting (it does not enforce it) instead of dropping it. With it, F-1 end to end too: server
// starts of this version and a confirmation with the older version's CLI code (red team 1.11 owner state). Offline, scratch HOME.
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

{
  // red team 1.11 owner state, F-1: Leeway never writes `allowlistParties: false` (a state holds the field only when on),
  // but a held record needs no proof, so an agent can append one carrying it with a bait change. A confirmation an older
  // version signs (it cannot show the switch) never turns it off: an explicit `false` is inherited like a missing field,
  // unless a v4 proof names the switch. The record is still taken with its own hash (the same head for every version)
  const a = anchorOf(ON), f0 = O.fold([a]);
  const bait = { ...st(25, true), limits: { ...st(25, true).limits, allowlistParties: false } };
  const h = heldRec(f0, bait, '00112233445566f1');
  const f10 = O.fold([a, h, conf110(h)]);
  check('F-1: an explicit `false` in a held record confirmed by 1.10 (sig3 only): the bait applies, the switch stays on, the record\'s own hash', f10.ignored.length === 0 && ap(f10) && f10.accepted.limits.dailyLimitUsd === 25 && f10.acceptedHash === h.to && /kept: limits\.allowlistParties/.test(f10.history.at(-1).how), { ignored: f10.ignored.map((x) => x.why), how: f10.history.at(-1)?.how });
  const h3 = heldRec(f0, bait, '00112233445566f2', LEGACY);
  const f3 = O.fold([a, h3, conf110(h3)]);
  check('F-1: ... the same with a 1.10-shaped held record (`knows` the TTL only)', f3.ignored.length === 0 && ap(f3) && f3.accepted.limits.dailyLimitUsd === 25);
  const h2 = heldRec(f0, bait, '00112233445566f3', undefined);
  delete h2.knows;
  const c2 = { v: 1, at: '2026-12-25T00:03:00Z', kind: 'confirmed', change: h2.change, nonce: h2.nonce, from: h2.from, to: h2.to, state: h2.state, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(O.changePayload(h2, 'confirm', 2)) } };
  const f2 = O.fold([a, h2, c2]);
  check('F-1: ... and with a 1.5.x-shaped record and v2 decision (no `knows`)', f2.ignored.length === 0 && ap(f2) && f2.accepted.limits.dailyLimitUsd === 25, f2.ignored.map((x) => x.why));
  const strip = { ...conf111(h), proof: { ...conf111(h).proof, sig4: undefined } };
  const fs4 = O.fold([a, h, strip]);
  check('F-1: ... and with a 1.11 decision whose sig4 was stripped', fs4.ignored.length === 0 && ap(fs4) && fs4.accepted.limits.dailyLimitUsd === 25);
  const f11 = O.fold([a, h, conf111(h)]);
  check('F-1: confirmed by this version (v4 names the switch, the owner was shown "on -> off"): off applies', f11.ignored.length === 0 && !ap(f11) && f11.accepted.limits.dailyLimitUsd === 25 && h.items.includes(ITEM), { ignored: f11.ignored.map((x) => x.why), items: h.items });
  const wrong = { ...st(25, true), limits: { ...st(25, true).limits, allowlistParties: 0 } };
  const hw = heldRec(f0, wrong, '00112233445566f4');
  const fw0 = O.fold([a, hw, conf110(hw)]);
  check('F-1: a value Leeway never writes (0) reads as on and is never set aside', fw0.ignored.length === 0 && ap(fw0));
  corpus['F-1: explicit false, confirmed by 1.10'] = [a, h, conf110(h)];
  corpus['F-1: explicit false (1.10-shaped held record), confirmed by 1.10'] = [a, h3, conf110(h3)];
  corpus['F-1: explicit false, v2 decision'] = [a, h2, c2];
  corpus['F-1: explicit false, 1.11 decision with sig4 stripped'] = [a, h, strip];
  corpus['F-1: explicit false, confirmed by 1.11'] = [a, h, conf111(h)];
}
{
  // red team 1.11 owner state, F-2: after an older start (the F7 warning), only a confirmation whose v4 proof binds the
  // switch (made by 1.11) clears it; one an older version made, with the switch carried explicitly on, does not
  const a = anchorOf(ON), f0 = O.fold([a]);
  const t10 = rec('tightened', f0.acceptedHash, st(40, false), LEGACY);
  const f10 = O.fold([a, t10]);
  const h = heldRec(f10, st(45, true), '00112233445566e1');
  const fo = O.fold([a, t10, h, conf110(h)]);
  check('F-2: a confirmation by 1.10 of a change that carries the switch on (nothing inherited) does not clear the older-start warning', fo.ignored.length === 0 && ap(fo) && fo.accepted.limits.dailyLimitUsd === 45 && /^confirmed \(owner key\)/.test(fo.history.at(-1).how) && O.olderUnenforcedAt(fo) === t10.at, { how: fo.history.at(-1)?.how, at: O.olderUnenforcedAt(fo) });
  const s4 = { ...conf111(h), proof: { ...conf111(h).proof, sig4: undefined } };
  check('F-2: ... nor does a 1.11 decision with sig4 stripped', O.olderUnenforcedAt(O.fold([a, t10, h, s4])) === t10.at);
  const fn = O.fold([a, t10, h, conf111(h)]);
  check('F-2: a confirmation by this version (sig4 binds the switch) clears it, and its history entry says what it proves', O.olderUnenforcedAt(fn) === null && Array.isArray(fn.history.at(-1).proves) && fn.history.at(-1).proves.includes('limits.allowlistParties'), fn.history.at(-1));
}
{
  // the other 1.11 owner-state field a held record can carry explicitly: the circuit breaker (limits.breaker). A value that
  // is not a valid breaker sets the record aside (fails closed); a valid looser one confirmed by 1.10 is kept no looser
  const BRK = { on: true, outflowPct: 50, outflowUsd: null, outflowMin: 15, denials: 5, denialsMin: 10, newPayees: 3, newPayeesMin: 60, failedPayments: 3, failedPaymentsMin: 30, signals: ['outflow', 'denials', 'new_payees', 'failed_payments'] };
  const withBr = (s, br) => ({ ...s, limits: { ...s.limits, breaker: br } });
  const a = anchorOf(withBr(ON, BRK)), f0 = O.fold([a]);
  const brOk = f0.ignored.length === 0 && f0.accepted.limits.breaker;
  check('breaker: the anchor with the breaker on is taken', Boolean(brOk), f0.ignored.map((x) => x.why));
  if (brOk) {
    // red team round 2, G-1: taken as 1.10 takes it (the same head), the field read as the breaker in force
    const BAD = [false, null, true, 0, 'off', [], {}, { on: false }, (({ outflowUsd, ...b }) => b)(BRK)];
    BAD.forEach((v, i) => {
      const hb = heldRec(f0, withBr(st(25, true), v), `00112233445566c${i}`);
      const fb = O.fold([a, hb, conf110(hb)]);
      check(`breaker (G-1): an explicit ${JSON.stringify(v).slice(0, 40)} in a held record confirmed by 1.10: taken with its own hash, the bait applies, the breaker in force stays`, fb.ignored.length === 0 && fb.accepted.limits.breaker?.denials === 5 && fb.accepted.limits.dailyLimitUsd === 25 && fb.acceptedHash === hb.to && /kept: limits\.breaker/.test(fb.history.at(-1).how), { ignored: fb.ignored.map((x) => x.why), br: fb.accepted.limits.breaker, how: fb.history.at(-1)?.how });
      const t = rec('tightened', f0.acceptedHash, withBr(st(40, true), v), O.KNOWS);
      const ft = O.fold([a, t]);
      check(`breaker (G-1): ... and in an unsigned tightening (the agent alone): taken, the breaker in force stays`, ft.ignored.length === 0 && ft.accepted.limits.breaker?.denials === 5 && ft.accepted.limits.dailyLimitUsd === 40 && ft.acceptedHash === t.to, { ignored: ft.ignored.map((x) => x.why), br: ft.accepted.limits.breaker });
      if (i < 2 || i === 7) { corpus[`G-1: breaker ${JSON.stringify(v)} in a held record, confirmed by 1.10`] = [a, hb, conf110(hb)]; corpus[`G-1: breaker ${JSON.stringify(v)} in an unsigned tightening`] = [a, t]; }
    });
    const loose = withBr(st(25, true), { ...f0.accepted.limits.breaker, denials: 50 });
    const hl = heldRec(f0, loose, '00112233445566d9');
    const fl = O.fold([a, hl, conf110(hl)]);
    check('breaker: a valid looser breaker confirmed by 1.10 (no sigBreaker): taken, the breaker kept no looser (keepBreaker)', fl.ignored.length === 0 && fl.accepted.limits.breaker?.denials === 5 && fl.accepted.limits.dailyLimitUsd === 25 && fl.acceptedHash === hl.to, { ignored: fl.ignored.map((x) => x.why), br: fl.accepted.limits.breaker });
    corpus['breaker: a looser breaker, confirmed by 1.10'] = [a, hl, conf110(hl)];
  }
}
{
  // red team 1.11 owner state, Q2: the default advice for a held change names this version's CLI (an older CLI cannot
  // show the 1.11 settings), from package.json, so it is right after the release bump without an edit
  const version = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
  const adv = O.heldAdvice({ change: 'C0FFEE0000000000A', items: ['LEEWAY_DAILY_LIMIT_USD 50 -> 100'] });
  check(`Q2: the default confirm advice names \`npx -y leeway-mcp@${version} owner-key confirm <id>\``, adv.includes(`\`npx -y leeway-mcp@${version} owner-key confirm C0FFEE0000000000A\``), adv);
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
    // (F-1: a record that itself holds `false` is carried as it is by the older version, which does not read the field;
    // this version keeps the switch on, and on every record an older version writes after it: checked below)
    if (!name.startsWith('F-1: explicit false') || /confirmed by 1\.11$/.test(name)) check(`${v} on "${name}": the switch is carried (on wherever this version reads on)`, !ap(n) || O.flagOn(o.accepted.limits, 'allowlistParties'), o.accepted.limits);
    else {
      // the older version's next record (a tightening from the state it accepted, `false` included): this version keeps it on
      const next = { ...o.accepted, limits: { ...o.accepted.limits, dailyLimitUsd: 20 } };
      const t = rec('tightened', o.acceptedHash, next, LEGACY, { at: '2026-12-25T00:09:00Z' });
      const n2 = O.fold([...recs, t]), o2 = OO.fold([...recs, t]);
      check(`${v} on "${name}": the older version carries the record's \`false\`, and its next record keeps the switch on here, on the same head`, ap(n) && ap(n2) && n2.ignored.length === 0 && n2.accepted.limits.dailyLimitUsd === 20 && n2.head === o2.head, { n2: n2.ignored.map((x) => x.why), ap: ap(n2) });
    }
  }
}

// 4. F-1 end to end (red team 1.11 owner state, poc-flagfalse): server starts of this version, a held record the agent
// appends with `allowlistParties: false` and a bait daily-limit raise, the owner's confirmation with the OLDER version's
// CLI code (its decideChange, as `owner-key confirm` runs it: it shows only the bait), then the next start of this
// version: the switch stays on, and this version and the older one fold the file to the same head. Children, each in its
// own scratch HOME under ROOT, without any LEEWAY_* of the caller
if (!OLDER) console.log('- F-1 end to end with the older CLI: skipped (set LEEWAY_TEST_OLDER_110)');
else {
  const { spawnSync } = await import('node:child_process');
  const SRC = path.resolve('src'), OSRC = path.join(OLDER, 'src');
  const PASS = 'allowlist parties ownerstate test passphrase';
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const script = (X, env, code, src = SRC) => {
    const f = path.join(X.h, `s${crypto.randomBytes(4).toString('hex')}.mjs`);
    fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(src).href + '/'));
    const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 120000, cwd: path.dirname(src) });
    try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
  };
  const homeOf = (name) => {
    const h = path.join(ROOT, `e2e-${name}`);
    for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
    const cfg = path.join(h, 'config.env'), tmp = path.join(h, 'tmp');
    const env = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp, LEEWAY_CONFIG: cfg, LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off' };
    const X = { h, cfg, file: path.join(h, '.leeway-mcp', 'ledger.owner.jsonl') };
    const keyFile = path.join(h, 'keys', 'owner-key.json');
    const k = script(X, env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(keyFile)})));`);
    X.env = { ...env, LEEWAY_OWNER_KEY_FILE: keyFile, LEEWAY_OWNER_PUBKEY: k.publicKey };
    return X;
  };
  // a server start as far as the owner state goes (index.js commitOwnerState)
  const start = (X) => script(X, X.env, `import 'SRC/load-config.js'; import { evaluateOwnerState } from 'SRC/ownerstate.js'; import { applyOwnerStateWithTrust, recordLimitsInForce, probationEffective, markSeen } from 'SRC/ownertrust.js'; import { breakerConfig } from 'SRC/breaker.js'; import { policy } from 'SRC/policy.js';
    const before = evaluateOwnerState()?.recorded?.head ?? null; const ev = evaluateOwnerState({ write: true }); try { markSeen(before); } catch {}
    const tr = applyOwnerStateWithTrust(ev); try { recordLimitsInForce(probationEffective(tr, ev)); } catch {}
    console.log(JSON.stringify({ flag: policy.allowlistParties === true, daily: policy.dailyLimitUsd, breaker: breakerConfig.enabled === true, denials: breakerConfig.denials ?? null, held: ev.held.length }));`);
  const forge = (X, mut) => script(X, X.env, `const O = await import('SRC/ownerstate.js'); const fs = await import('node:fs'); const crypto = await import('node:crypto');
    const file = ${JSON.stringify(X.file)}; const f = O.fold(O.readRecords(file).records);
    const s = JSON.parse(JSON.stringify(f.accepted)); (${mut})(s.limits);
    const to = O.stateHash(s); const r = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, to), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to, state: s, knows: O.KNOWS, items: ['LEEWAY_DAILY_LIMIT_USD 20 -> 25'] };
    fs.appendFileSync(file, JSON.stringify(r) + '\\n'); console.log(JSON.stringify({ change: r.change }));`);
  // the owner confirms with the CLI code of tree `src`: what it lists before the passphrase, then decideChange
  const confirm = (X, id, src) => script(X, X.env, `import 'SRC/load-config.js'; const O = await import('SRC/ownerstate.js'); const W = await import('SRC/owner.js');
    const ev = O.evaluateOwnerState(); const shown = O.heldChange(ev, ${JSON.stringify(id)}).items;
    let res; try { res = O.decideChange(${JSON.stringify(id)}, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}, process.env.LEEWAY_OWNER_KEY_FILE), ev }); res = { ok: true }; } catch (e) { res = { error: e.message }; }
    console.log(JSON.stringify({ shown, res }));`, src);
  const headAt = (X, src) => script(X, X.env, `const O = await import('SRC/ownerstate.js'); const f = O.fold(O.readRecords(${JSON.stringify(X.file)}).records); console.log(JSON.stringify({ head: f.head, ignored: f.ignored.length }));`, src);
  const CFG = 'LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\nLEEWAY_DAILY_LIMIT_USD=20\n';
  const scenario = (name, mut, src, agentCfg = 'LEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\nLEEWAY_DAILY_LIMIT_USD=25\n') => {
    const X = homeOf(name);
    fs.writeFileSync(X.cfg, CFG);
    start(X); const s0 = start(X);
    const fg = forge(X, mut);
    const c = confirm(X, fg.change, src);
    fs.writeFileSync(X.cfg, agentCfg); // the agent's settings for the next start: the switch not set, daily 25
    const s1 = start(X);
    return { s0, fg, c, s1, heads: [headAt(X, SRC), headAt(X, OSRC)] };
  };
  const v = `older ${JSON.parse(fs.readFileSync(path.join(OLDER, 'package.json'), 'utf8')).version}`;
  const sameHead = (r) => r.heads[0].head && r.heads[0].head === r.heads[1].head && r.heads[0].ignored === r.heads[1].ignored;
  const A = scenario('a', '(l) => { l.dailyLimitUsd = 25; l.allowlistParties = false; }', OSRC);
  check(`F-1 e2e: the ${v} CLI shows only the bait and confirms it`, A.s0.flag === true && A.c.res?.ok === true && !(A.c.shown ?? []).some((i) => /ALLOWLIST_PARTIES/.test(i)), A.c);
  check(`F-1 e2e: after that confirmation the next start of this version keeps the switch on (the bait applies)`, A.s1.flag === true && A.s1.daily === 25, A.s1);
  check(`F-1 e2e: this version and ${v} fold the file to the same head`, sameHead(A), A.heads);
  const E = scenario('e', '(l) => { l.dailyLimitUsd = 25; l.breaker = { ...l.breaker, denials: 50 }; }', OSRC, 'LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=50\nLEEWAY_DAILY_LIMIT_USD=25\n');
  check(`F-1 e2e (breaker): a looser breaker in the bait, confirmed with the ${v} CLI: the breaker is kept at 5 denials, same head`, E.c.res?.ok === true && E.s1.breaker === true && E.s1.denials === 5 && E.s1.flag === true && sameHead(E), { c: E.c, s1: E.s1, heads: E.heads });
  const F = scenario('f', '(l) => { l.dailyLimitUsd = 25; l.allowlistParties = false; }', SRC);
  check('F-1 e2e (control): the CLI of this version shows "on -> off" before the passphrase, and its confirmation turns the switch off', (F.c.shown ?? []).includes(ITEM) && F.c.res?.ok === true && F.s1.flag === false && sameHead(F), { c: F.c, s1: F.s1, heads: F.heads });

  // G-1 (red team 1.11 owner state round 2, r2-invalid-brk-agentonly / r2-invalid-brk-dos): a record whose breaker is not a
  // valid one, then a start of the older version. Before the fix 1.10 took it, 1.11 set it aside, the heads parted and the
  // next 1.11 start refused ("on top", naming 1.5.2). Now 1.11 takes it too, reading the breaker in force
  const startOld = (X) => script(X, X.env, `import 'SRC/load-config.js'; import { evaluateOwnerState } from 'SRC/ownerstate.js'; import { applyOwnerStateWithTrust } from 'SRC/ownertrust.js'; import { policy } from 'SRC/policy.js';
    const ev = evaluateOwnerState({ write: true }); applyOwnerStateWithTrust(ev); console.log(JSON.stringify({ daily: policy.dailyLimitUsd }));`, OSRC);
  const OLD_CFG = 'LEEWAY_DAILY_LIMIT_USD=20\n';
  for (const [label, val, knows] of [['null, knows KNOWS', 'null', 'O.KNOWS'], ['null, knows [ttl]', 'null', "['limits.reservationTtlSeconds']"], ['{on:false}', '{ on: false }', 'O.KNOWS'], ['outflowUsd missing', '(({ outflowUsd, ...b }) => b)(s.limits.breaker)', 'O.KNOWS']]) {
    const X = homeOf(`g1-${crypto.randomBytes(3).toString('hex')}`);
    fs.writeFileSync(X.cfg, CFG);
    start(X); start(X);
    script(X, X.env, `const O = await import('SRC/ownerstate.js'); const fs = await import('node:fs');
      const file = ${JSON.stringify(X.file)}; const f = O.fold(O.readRecords(file).records);
      const s = JSON.parse(JSON.stringify(f.accepted)); s.limits.breaker = ${val};
      fs.appendFileSync(file, JSON.stringify({ v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: ${knows} }) + '\\n'); console.log('{}');`);
    fs.writeFileSync(X.cfg, OLD_CFG);
    const o = startOld(X);
    fs.writeFileSync(X.cfg, CFG);
    const s1 = start(X);
    const heads = [headAt(X, SRC), headAt(X, OSRC)];
    check(`G-1 e2e (${label}): an unsigned record with an invalid breaker, then an ${v} start: the owner's next start of this version runs, the breaker on at 5 refusals and the switch on, on the same head`, !o.error && !s1.error && s1.breaker === true && s1.denials === 5 && s1.flag === true && sameHead({ heads }), { o: o.error?.slice(-200), s1: s1.error?.slice(-300) ?? s1, heads });
  }
  {
    const X = homeOf('g1-bait');
    fs.writeFileSync(X.cfg, CFG);
    start(X); start(X);
    const fg = forge(X, '(l) => { l.dailyLimitUsd = 25; l.breaker = null; }');
    const shown = script(X, X.env, `import 'SRC/load-config.js'; const O = await import('SRC/ownerstate.js'); const ev = O.evaluateOwnerState(); console.log(JSON.stringify({ held: O.allHeld(ev).map((h) => [h.change, h.items]), ignored: ev.ignored.length }));`);
    check('G-1 e2e (bait): this version lists the forged held change, and says its breaker value is not read', (shown.held ?? []).some(([id, items]) => id === fg.change && items.includes('LEEWAY_DAILY_LIMIT_USD 20 -> 25') && items.includes(O.BREAKER_NOT_READ_ITEM)), shown);
    const c = confirm(X, fg.change, OSRC);
    fs.writeFileSync(X.cfg, 'LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\nLEEWAY_DAILY_LIMIT_USD=25\n');
    const s1 = start(X);
    fs.writeFileSync(X.cfg, OLD_CFG.replace('20', '25'));
    const o = startOld(X);
    fs.writeFileSync(X.cfg, 'LEEWAY_ALLOWLIST_PARTIES=on\nLEEWAY_BREAKER=on\nLEEWAY_BREAKER_DENIALS=5\nLEEWAY_DAILY_LIMIT_USD=25\n');
    const s2 = start(X);
    const heads = [headAt(X, SRC), headAt(X, OSRC)];
    check(`G-1 e2e (bait): confirmed with the ${v} CLI, then starts of this version, ${v} and this version again: all run, the breaker stays on at 5, the bait applies, on the same head`, c.res?.ok === true && !s1.error && !o.error && !s2.error && s1.breaker === true && s1.denials === 5 && s2.breaker === true && s2.denials === 5 && s2.daily === 25 && s2.flag === true && sameHead({ heads }), { c: c.res, s1: s1.error?.slice(-300) ?? s1, o: o.error?.slice(-200), s2: s2.error?.slice(-300) ?? s2, heads });
  }
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
