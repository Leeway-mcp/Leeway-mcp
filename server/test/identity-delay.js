// Delayed owner identity changes (1.15, LEEWAY_LOOSEN_DELAY, docs/LOOSEN_DELAY.md): with a loosen delay in force, a
// change of who decides (an owner key that appears, changes or is removed, the opt-out, a Telegram owner chat added,
// changed or removed) waits too. The first confirmation starts the wait (a ledger entry; nothing is recorded in the owner
// state), a confirmation after it applies the change, and anyone may cancel the wait. A confirmed identity change in the
// owner state without that wait in the ledger (another tool, an older version, a copied file) is not in force: the owner
// key and Telegram owner chat before it stay. Covered here:
//   1. which items are identity items (and that a tightening of the owner identity is not one);
//   2. in process, with an owner key and a 1 minute delay: the first confirm starts the wait, a confirm before its end
//      applies nothing, cancel ends it, a confirm after it records the change (the new key is in force), the ledger rule
//      on the records (no wait, a cancel inside the wait, a wait shorter than the delay: not in force);
//   3. the CLI: `owner-key changes` (WAITING), `doctor` (a waiting owner change row).
// Offline. Scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and state paths; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-identity-delay-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const H = path.join(ROOT, 'home');
for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const BASE_ENV = { HOME: H, USERPROFILE: H, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_LOOSEN_DELAY: '1m', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'owner-key.json') };
Object.assign(process.env, BASE_ENV);

let failed = 0, passed = 0;
// the canonical form Leeway signs (sorted keys) of a flat payload
const canon = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${cond || !extra ? '' : `  · ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`}`); if (cond) passed++; else failed++; };

const O = await import('../src/ownerstate.js');
const owner = await import('../src/owner.js');

// 1. identity items
{
  const base = O.configuredStateWithKey();
  const keyed = (k) => ({ ...base, owner: { mode: 'key', key: k } });
  const A = 'A'.repeat(43) + '=', B = 'B'.repeat(43) + '=';
  check('identity: another owner key is an identity item', O.identityItems(keyed(A), keyed(B)).some((i) => /the owner key changed/.test(i)));
  check('identity: removing the owner key is one', O.identityItems(keyed(A), { ...base, owner: { mode: 'strict', key: null } }).some((i) => /was removed/.test(i)));
  check('identity: a Telegram owner chat added or removed is one', O.identityItems(base, { ...base, telegram: 'tg1' }).length === 1 && O.identityItems({ ...base, telegram: 'tg1' }, base).length === 1);
  check('identity: a raised limit is not (it waits as a limit)', O.identityItems(base, { ...base, limits: { ...base.limits, perTxLimitUsd: base.limits.perTxLimitUsd + 1 } }).length === 0);
  check('identity: from the opt-out to an owner key is a tightening, not delayed', O.identityItems({ ...base, owner: { mode: 'opt-out', key: null } }, keyed(A)).length === 0);
}

// 2. in process, keyed
const PASS = 'correct horse battery staple';
owner.initOwnerKey(PASS);
{
  const script = `
    const owner = await import(${JSON.stringify(new URL('../src/owner.js', import.meta.url).href)});
    const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
    const P = await import(${JSON.stringify(new URL('../src/policy.js', import.meta.url).href)});
    const crypto = await import('node:crypto');
    const fs = await import('node:fs');
    const out = {};
    // the clock, stubbed forward below (decideChange never takes a time later than the process clock)
    const realNow = Date.now; let off = 0; Date.now = () => realNow() + off;
    const canon = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
    const key = owner.unlockOwnerKey(${JSON.stringify(PASS)});
    const ev0 = O.evaluateOwnerState({ write: true });
    out.delay = ev0.accepted.limits.loosenDelaySeconds;
    const A = ev0.accepted.owner.key;
    const kpB = crypto.generateKeyPairSync('ed25519');
    const B = kpB.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    // B's private key, for section 3 (B is the owner key in force there)
    fs.writeFileSync(${JSON.stringify(path.join(ROOT, 'key-b.pem'))}, kpB.privateKey.export({ format: 'pem', type: 'pkcs8' }));
    const f = O.fold(O.readRecords(O.ownerStateFile).records);
    const NEW = { ...f.accepted, owner: { mode: 'key', key: B } };
    const h = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(NEW)), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to: O.stateHash(NEW), state: NEW, knows: O.KNOWS, items: O.looser(f.accepted, NEW) };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(h) + '\\n');
    const nrec = () => O.readRecords(O.ownerStateFile).records.length;
    const n0 = nrec();
    const r1 = O.decideChange(h.change, { signer: key, by: 'cli' });
    out.r1 = { waiting: r1.waiting ?? null, queued: r1.queued ?? null, recorded: nrec() - n0 };
    const ev1 = O.evaluateOwnerState();
    out.ev1 = { owner: ev1.accepted.owner.key === A, waits: O.identityWaits(ev1).map((w) => w.change), line: O.identityWaitLine(O.identityWaits(ev1)[0]), held: ev1.recordedHeld.find((x) => x.change === h.change)?.identityWait ?? null };
    const r2 = O.decideChange(h.change, { signer: key, by: 'cli' });
    out.r2 = { waiting: r2.waiting ?? null, recorded: nrec() - n0 };
    // another key cannot confirm (or start the wait)
    try { O.decideChange(h.change, { signer: crypto.generateKeyPairSync('ed25519').privateKey, by: 'cli' }); out.other = 'confirmed'; } catch (e) { out.other = e.message; }
    const c = O.cancelLoosening(h.change, { by: 'cli' });
    out.cancel = { waitCancelled: c.waitCancelled === true, waits: O.identityWaits(O.evaluateOwnerState()).length };
    // a time later than the clock is not taken (it is clamped): the wait is not over
    const rf = O.decideChange(h.change, { signer: key, by: 'cli', now: Date.now() + 7 * 3600e3 });
    out.rf = { waiting: rf.waiting ?? null, recorded: nrec() - n0 };
    O.cancelLoosening(h.change, { by: 'cli' });
    off = 70_000;
    const later = Date.now();
    const r3 = O.decideChange(h.change, { signer: key, by: 'cli' });
    out.r3 = { waiting: r3.waiting ?? null, recorded: nrec() - n0 };
    off = 70_000 + 61_000;
    const r4 = O.decideChange(h.change, { signer: key, by: 'cli' });
    out.r4 = { waiting: r4.waiting ?? null, recorded: nrec() - n0 };
    const ev4 = O.evaluateOwnerState({ now: later + 61_000 });
    out.ev4 = { accepted: ev4.recorded.accepted.owner.key === B, effective: ev4.effective.owner.key === B, identityHeld: ev4.identityHeld, delayed: ev4.delayed.map((p) => ({ status: p.status, identity: Boolean(p.identity?.length) })) };
    // the ledger rule on the records as they are now (the valid record for B is the last confirmed one)
    const recs = O.readRecords(O.ownerStateFile).records;
    const L = P.ledgerOwnerSafety();
    const conf = L.confirmed.get(h.change);
    out.rule = {
      asIs: O.identityInForce(recs, { ledger: L }),
      noWait: O.identityInForce(recs, { ledger: { ...L, waits: new Map() } })?.owner?.key === A,
      cancelInside: O.identityInForce(recs, { ledger: { ...L, cancels: new Map([[h.nonce, [...(L.cancels.get(h.nonce) ?? []), conf - 1000]]]) } })?.owner?.key === A,
      short: O.identityInForce(recs, { ledger: { ...L, confirmed: new Map([[h.change, O.identityWait(L, h, { owner: { mode: 'key', key: A }, telegram: null }) + 30_000]]) } })?.owner?.key === A,
      // a wait entry without the owner key's proof (anything can append one) does not count: the same as no wait
      unsigned: O.identityInForce(recs, { ledger: { ...L, waits: new Map([[h.nonce, (L.waits.get(h.nonce) ?? []).map((w) => ({ ...w, via: null, sig: null }))]]) } })?.owner?.key === A,
      // nor one signed by another key, or the owner key's proof for another held change
      otherKey: O.identityInForce(recs, { ledger: { ...L, waits: new Map([[h.nonce, (L.waits.get(h.nonce) ?? []).map((w) => ({ ...w, via: 'owner', sig: crypto.sign(null, Buffer.from(canon(O.identityWaitPayload(h))), crypto.generateKeyPairSync('ed25519').privateKey).toString('base64') }))]]) } })?.owner?.key === A,
      otherNonce: O.identityInForce(recs, { ledger: { ...L, waits: new Map([[h.nonce, (L.waits.get(h.nonce) ?? []).map((w) => ({ ...w, via: 'owner', sig: crypto.sign(null, Buffer.from(canon(O.identityWaitPayload({ ...h, nonce: 'ffffffffffffffff' }))), key).toString('base64') }))]]) } })?.owner?.key === A,
      pendingNoWait: O.pendingLoosenings(recs, { ledger: { ...L, waits: new Map() }, now: later + 61_000 }).map((p) => p.status),
    };
    out.noWaitLine = O.pendingLine(O.pendingLoosenings(recs, { ledger: { ...L, waits: new Map() }, now: later + 61_000 }).at(-1));
    console.log('RESULT ' + JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...BASE_ENV }, encoding: 'utf8', timeout: 120000, cwd: path.join(HERE, '..') });
  const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
  let o = null;
  try { o = JSON.parse(line); } catch { o = null; }
  check('child: the keyed part ran', Boolean(o), (r.stdout + r.stderr).slice(-2000));
  if (o) {
    check('anchored with a 1 minute loosen delay', o.delay === 60, o.delay);
    check('first confirm: the wait starts, nothing is recorded in the owner state', o.r1.waiting?.started === true && !o.r1.queued && o.r1.recorded === 0 && o.r1.waiting.items.some((i) => /owner key changed/.test(i)), o.r1);
    check('while it waits: the old key stays anchored; the held change shows its wait', o.ev1.owner && o.ev1.waits.length === 1 && o.ev1.held?.delay === 60 && /WAITING \(loosen delay 1m\)/.test(o.ev1.line), o.ev1);
    check('a confirm before the wait ends: still waiting, nothing recorded, no second wait', o.r2.waiting?.started === false && o.r2.recorded === 0, o.r2);
    check('another key cannot confirm it', /is not the anchored owner key/.test(o.other), o.other);
    check('cancel: the wait ends, the change stays held', o.cancel.waitCancelled && o.cancel.waits === 0, o.cancel);
    check('a confirm with a time later than the clock: still waiting, nothing recorded (the time is clamped)', o.rf.waiting && o.rf.recorded === 0, o.rf);
    check('a confirm after the cancel starts a new wait', o.r3.waiting?.started === true && o.r3.recorded === 0, o.r3);
    check('a confirm after the wait: the change is recorded', !o.r4.waiting && o.r4.recorded === 1, o.r4);
    check('the new owner key is in force (recorded and effective), nothing held back', o.ev4.accepted && o.ev4.effective && o.ev4.identityHeld === null && o.ev4.delayed.some((p) => p.identity && p.status === 'in-force'), o.ev4);
    check('rule: with the wait in the ledger, the recorded identity is the one in force', o.rule.asIs === null, o.rule.asIs);
    check('rule: the same record without a wait in the ledger: the old key stays in force', o.rule.noWait === true);
    check('rule: a cancel inside the wait: the old key stays in force', o.rule.cancelInside === true);
    check('rule: a confirmation sooner than the delay after the wait: the old key stays in force', o.rule.short === true);
    check('rule: a wait entry without the owner key\'s proof does not count (the old key stays in force)', o.rule.unsigned === true);
    check('rule: a wait signed by another key, or the owner key\'s proof of another held change, does not count', o.rule.otherKey === true && o.rule.otherNonce === true, o.rule);
    check('rule: without a wait, the loosening reads as undated (its floor holds)', o.rule.pendingNoWait.at(-1) === 'undated', o.rule.pendingNoWait);
    check('rule: its line says the owner key before it stays in force', /without the wait the loosen delay asks for an owner identity change/.test(o.noWaitLine), o.noWaitLine);
  }
}

// 3. the CLI, on a second held identity change (a Telegram owner chat removed is not possible without one: another key)
{
  const script = `
    const owner = await import(${JSON.stringify(new URL('../src/owner.js', import.meta.url).href)});
    const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
    const crypto = await import('node:crypto');
    const fs = await import('node:fs');
    const f = O.fold(O.readRecords(O.ownerStateFile).records);
    const C = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const NEW = { ...f.accepted, owner: { mode: 'key', key: C } };
    const h = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(NEW)), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to: O.stateHash(NEW), state: NEW, knows: O.KNOWS, items: O.looser(f.accepted, NEW) };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(h) + '\\n');
    console.log('RESULT ' + JSON.stringify({ change: h.change }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...BASE_ENV }, encoding: 'utf8', timeout: 60000, cwd: path.join(HERE, '..') });
  const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
  let change = null;
  try { change = JSON.parse(line).change; } catch { change = null; }
  check('child: a second held key change', Boolean(change), (r.stdout + r.stderr).slice(-800));
  // the wait is started through the ledger (what a first confirmation writes): the CLI reads it like any other
  const P = await import('../src/policy.js');
  const f = O.fold(O.readRecords(O.ownerStateFile).records);
  const nonce = [...f.held.values()].find((x) => x.change === change)?.nonce;
  const cli = (args) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...process.env, ...BASE_ENV }, encoding: 'utf8', timeout: 60000 });
  const hr = [...f.held.values()].find((x) => x.change === change);
  // an unsigned wait entry (what anything running as the OS user can append) is not a wait: nothing is WAITING
  check('an unsigned wait entry is written', Boolean(nonce && P.recordEvent('owner_loosen_queued', { target: nonce, by: 'cli', identity: true, expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: `${change}: test` })));
  const ch0 = cli(['owner-key', 'changes']);
  check('owner-key changes: an unsigned wait is not a wait (no WAITING line)', ch0.status === 0 && !/WAITING owner change/.test(ch0.stdout), ch0.stdout.slice(-800));
  // the wait as a first confirmation writes it: signed with the owner key
  const crypto = await import('node:crypto');
  // the owner key in force now is B (section 2 confirmed it)
  const okey = crypto.createPrivateKey(fs.readFileSync(path.join(ROOT, 'key-b.pem'), 'utf8'));
  const sig = crypto.sign(null, Buffer.from(canon(O.identityWaitPayload(hr))), okey).toString('base64');
  check('the signed wait entry is written', Boolean(nonce && P.recordEvent('owner_loosen_queued', { target: nonce, by: 'cli', identity: true, waitProof: { via: 'owner', sig }, expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: `${change}: test` })));
  const ch = cli(['owner-key', 'changes']);
  check('owner-key changes: a WAITING line with when it can be confirmed', new RegExp(`WAITING owner change ${change} WAITING \\(loosen delay 1m\\)[^\\n]*can be confirmed from`).test(ch.stdout), ch.stdout.slice(-1500) + ch.stderr.slice(-500));
  const dr = cli(['doctor']);
  check('doctor: a waiting owner change row', new RegExp(`waiting owner change ${change}`).test(dr.stdout + dr.stderr), (dr.stdout + dr.stderr).slice(-2500));
  const cn = cli(['owner-state', 'cancel', change]);
  check('owner-state cancel: the wait is cancelled, the change stays held', cn.status === 0 && /the wait of owner change [A-Z0-9]+ was cancelled/.test(cn.stdout), cn.stdout + cn.stderr);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
