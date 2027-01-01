// Owner safety review 3 regressions (1.15, docs/POLICY_LOCK.md, docs/LOOSEN_DELAY.md, docs/STOP.md). Each section follows
// a probe of the third hands-on review, on its own scratch state folder:
//   1. locks the agent signs with a key of its own, then an owner-state reset it makes and the moved-aside file deleted:
//      a lock dated past the ledger clock never counts, the other is a ceiling only (no confirmation is refused, the
//      locks are not unknown), and the owner's accept-reset, signed with the owner key, ends it (a copy of the accept entry
//      without that signature does not);
//   2. the same with only the reset's ledger entry: the start moves the file aside as .unrecorded-*, which is read, so the
//      agent's locks never count;
//   3. 150,000 cancels for one held change: the owner state is read, the owner confirms, nothing overflows;
//   4. the stricter of two exit lists keeps @none (and its address check), and @none -> @w is a loosening;
//   5. @none!w: words the owner says are not receivers are not read as addresses; a low (mined) address is still refused;
//   6. a wait proof of any other shape than Leeway's is neither written nor kept;
//   7. (review 4, R4-L1) a lock entry dated ahead behind a filler entry dated ahead, then a reset: ignored today, and still
//      ignored by a process whose clock is 11 days on (the same ledger reads the same);
//   8. (review 4, R4-L2) the owner's accept ends the agent's lock, and a later owner key rotation does not bring it back.
// Offline. A scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP per section; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const TOP = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-owner-safety-review-3-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LEEWAY_/i.test(k)));
const u = (f) => JSON.stringify(pathToFileURL(path.join(SRC, f)).href);

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${typeof extra === 'string' ? extra.slice(0, 900) : JSON.stringify(extra).slice(0, 900)}` : ''}`); if (cond) passed++; else failed++; };

function folder(tag, extra = {}) {
  const ROOT = path.join(TOP, tag);
  const H = path.join(ROOT, 'home');
  for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
  const BASE = { HOME: H, USERPROFILE: H, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50', ...extra };
  const child = (env, body, { off = 0 } = {}) => {
    const script = `
      ${off ? `{ const real = Date.now; Date.now = () => real() + ${off}; }` : ''}
      const T = await import(${u('ownertrust.js')});
      const O = await import(${u('ownerstate.js')});
      const owner = await import(${u('owner.js')});
      const P = await import(${u('policy.js')});
      const PL = await import(${u('policylock.js')});
      const crypto = (await import('node:crypto')).default;
      const fs = (await import('node:fs')).default;
      const out = {};
      try { ${body} } catch (e) { out.error = String(e?.message ?? e).slice(0, 400); }
      console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...clean, ...BASE, ...env }, encoding: 'utf8', timeout: 300000, cwd: ROOT, maxBuffer: 1 << 26 });
    const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
    try { return JSON.parse(line); } catch { return { raw: (r.stdout + r.stderr).slice(-1500) }; }
  };
  return { ROOT, H, child };
}
const VIEW = `const ev = O.evaluateOwnerState(); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).map((l) => ({ until: l.until, unverifiedKey: l.unverifiedKey === true })); out.perTx = ev.effective.limits.perTxLimitUsd; out.unknown = ev.locks?.unknown ?? null; out.problems = (ev.locks?.problems ?? []).map((p) => p.why);`;
const AGENT_LOCKS = `
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const day = 86400000, now = Date.now();
  const l1 = PL.signLock({ lock: 'pl_' + crypto.randomBytes(8).toString('hex'), op: 'add', rules: { perTxLimitUsd: 0.01 }, until: new Date(now + 366 * day).toISOString(), at: new Date(now).toISOString() }, privateKey);
  const l2 = PL.signLock({ lock: 'pl_' + crypto.randomBytes(8).toString('hex'), op: 'add', rules: { loosenDelaySeconds: 30 * 86400 }, until: new Date(now + 9 * 365 * day + 366 * day).toISOString(), at: new Date(now + 9 * 365 * day).toISOString() }, privateKey);
  out.e = Boolean(P.recordEvent('owner_policy_lock', { policyLock: l1, reason: 'x' })) && Boolean(P.recordEvent('owner_policy_lock', { policyLock: l2, reason: 'x' }));`;
const RAISE = (pass) => `
  O.evaluateOwnerState({ write: true }); const ev = O.evaluateOwnerState(); const h = (ev.recordedHeld ?? [])[0];
  out.held = h?.change ?? null;
  if (h) { try { const r = O.decideChange(h.change, { signer: owner.unlockOwnerKey(${JSON.stringify(pass)}), by: 'cli' }); out.confirm = r.waiting ? 'waiting' : 'confirmed'; } catch (e) { out.confirm = e.message.slice(0, 300); } }`;

/* ---------------- 1. the agent's locks and a reset it makes (probe r3-b, reset and delete) ---------------- */
console.log('-- 1. agent locks, a reset the agent makes, the moved-aside file deleted');
{
  const { ROOT, child } = folder('reset-delete');
  const K1 = path.join(ROOT, 'owner-key.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const b = child({ LEEWAY_OWNER_KEY_FILE: K1 }, AGENT_LOCKS);
  check('setup: the agent appends two locks signed with a key of its own', b.e === true, b);
  let v = child({ LEEWAY_OWNER_KEY_FILE: K1 }, VIEW);
  check('control: before any reset they count for nothing (perTx $5)', v.active?.length === 0 && v.perTx === 5, v);
  const c = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const r = O.resetOwnerState({ by: 'cli' }); if (r.moved) fs.unlinkSync(r.moved); out.deleted = Boolean(r.moved);`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  check('setup: the agent runs an owner-state reset and deletes the moved-aside file', c.deleted === true, c);
  v = child({ LEEWAY_OWNER_KEY_FILE: K1 }, VIEW);
  const yearOut = Date.now() + 367 * 86400e3;
  check('the lock signed nine years ahead of the ledger clock does not count; the other one ends within a year', v.active?.length === 1 && Date.parse(v.active[0].until) < yearOut, v);
  check('... it counts as a lock whose key cannot be checked, a ceiling (perTx $0.01)', v.active?.[0]?.unverifiedKey === true && v.perTx === 0.01, v);
  check('... the locks are not unknown, and doctor\'s problem names the way out', v.unknown === null && v.problems.some((p) => /ceilings only/.test(p) && /accept-reset/.test(p)), v);
  const e = child({ LEEWAY_OWNER_KEY_FILE: K1, LEEWAY_PER_TX_LIMIT_USD: '8' }, RAISE('owner pass'));
  check('the owner\'s confirmation of a raise is not refused', Boolean(e.held) && e.confirm === 'confirmed', e);
  // a copy of an accept entry the agent writes: signed with its own key, not the owner key in force
  const f = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const L = O.ledgerOwnerHeads();
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const sig = crypto.sign(null, Buffer.from(JSON.stringify({ resetSeq: L.resetSeq, t: 'leeway-accept-reset', v: 1 })), privateKey).toString('base64');
    out.w = Boolean(P.recordEvent('owner_state_reset_accepted', { target: 'entry-' + L.resetSeq, by: 'cli', reason: 'x', acceptProof: { key, sig } }));
    ${VIEW}`);
  check('an accept entry signed with another key than the owner key in force ends nothing', f.w === true && f.active?.length === 1 && f.perTx === 0.01, f);
  const g = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.acceptOwnerReset({ by: 'cli', signer: owner.unlockOwnerKey('owner pass') }); out.accepted = true; ${VIEW}`);
  check('the owner accepts the reset with the owner key: the agent\'s lock stops counting (perTx $5)', g.accepted === true && g.active?.length === 0 && g.perTx === 5, g);
}

/* ---------------- 2. only the reset's ledger entry (probe r3-b, entry only) ---------------- */
console.log('-- 2. a reset entry the agent appends alone');
{
  const { ROOT, H, child } = folder('entry-only');
  const K1 = path.join(ROOT, 'owner-key.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, AGENT_LOCKS);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `P.recordOwnerReset({ by: 'cli' }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const moved = fs.readdirSync(path.join(H, '.leeway-mcp')).some((n) => /\.unrecorded-\d+$/.test(n));
  const v = child({ LEEWAY_OWNER_KEY_FILE: K1 }, VIEW);
  check('the start moved the owner state aside as .unrecorded-*, which is read: the agent\'s locks count for nothing', moved && v.active?.length === 0 && v.perTx === 5 && v.unknown === null, { moved, v });
}

/* ---------------- 3. a flood of cancels for one held change (probe r3-d, MODE=held CANCELS=150000) ---------------- */
console.log('-- 3. 150,000 cancels for one held change');
{
  const { ROOT, H, child } = folder('cancels', { LEEWAY_LOOSEN_DELAY: '1m' });
  const OK = path.join(ROOT, 'owner-key.json'), AK = path.join(ROOT, 'agent-key.json');
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: AK }, `owner.initOwnerKey('agent pass'); out.ok = true;`);
  const b = child({ LEEWAY_OWNER_KEY_FILE: AK }, `const ev = O.evaluateOwnerState({ write: true }); out.h = ev.held.map((h) => ({ change: h.change, nonce: h.nonce }))[0] ?? null;`);
  check('setup: the agent\'s start with its own key holds an identity change', Boolean(b.h), b);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `P.recordEvent('owner_loosen_cancelled', { target: 'tmplc', by: 'cli', reason: 'x' }); out.ok = true;`);
  // appended raw, with a correct hash chain (the chain is unkeyed)
  const { entryHash } = await import(pathToFileURL(path.join(SRC, 'ledgerhash.js')).href);
  const LEDGER = path.join(H, '.leeway-mcp', 'ledger.jsonl');
  const lines = fs.readFileSync(LEDGER, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const tc = lines.find((e) => e.target === 'tmplc');
  let last = lines.at(-1), buf = [];
  const fd = fs.openSync(LEDGER, 'a');
  for (let i = 0; i < 150_000; i++) {
    const e = { ...tc, target: b.h?.nonce, seq: last.seq + 1, prev: last.hash };
    delete e.hash; e.hash = entryHash(e); buf.push(JSON.stringify(e)); last = e;
    if (buf.length >= 5000) { fs.writeSync(fd, buf.join('\n') + '\n'); buf = []; }
  }
  if (buf.length) fs.writeSync(fd, buf.join('\n') + '\n');
  fs.closeSync(fd);
  const v = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const ev = O.evaluateOwnerState(); out.read = Boolean(ev.effective); out.waits = O.identityWaits(ev).length; out.chainOk = P.ledgerOwnerSafety().chainOk; out.cancels = P.ledgerOwnerSafety().cancels.get(${JSON.stringify(b.h?.nonce)})?.length ?? 0;`);
  check('the owner state is read with them (no stack overflow)', v.read === true && v.chainOk === true && v.cancels === 150_000 && !v.error, v);
  const w = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const r = O.decideChange(${JSON.stringify(b.h?.change)}, { signer: owner.unlockOwnerKey('owner pass', ${JSON.stringify(OK)}), by: 'cli' }); out.started = r.waiting?.started === true; out.waits = O.identityWaits(O.evaluateOwnerState()).length;`);
  check('... and the owner\'s confirmation starts its wait', w.started === true && w.waits === 1 && !w.error, w);
  // lastCancelSeq: the last cancel before a seq, as a loop over every cancel reads it
  const O = await import(pathToFileURL(path.join(SRC, 'ownerstate.js')).href);
  const seqs = [3, 9, 10, 40, 41, 77];
  const L = { cancels: new Map([['n', seqs.map((seq) => ({ at: seq, seq }))], ['m', [{ seq: 40 }, { seq: 9 }, { seq: 77 }]]]) };
  const slow = (list, s) => list.reduce((m, x) => (x < s && x > m ? x : m), 0);
  const okAll = [0, 1, 3, 4, 9, 10, 11, 40, 41, 42, 77, 78, Infinity].every((s) => O.lastCancelSeq(L, 'n', s) === slow(seqs, s) && O.lastCancelSeq(L, 'm', s) === slow([40, 9, 77], s));
  check('lastCancelSeq finds the last cancel before a seq (in order, and out of order)', okAll && O.lastCancelSeq(L, 'none', 5) === 0);
}

/* ---------------- 4. the stricter of two exit lists keeps @none (probe r3-a #7) ---------------- */
console.log('-- 4. @none in an intersection');
const C = await import(pathToFileURL(path.join(SRC, 'reduceonly-core.js')).href);
const PLm = await import(pathToFileURL(path.join(SRC, 'policylock.js')).href);
const WALLET = '0x' + '11'.repeat(20), ATTACKER = '0x' + 'ad'.repeat(20);
const COMET = '0x' + 'c3'.repeat(20), WETH = '0x4200000000000000000000000000000000000006', USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SEL = '0xf3fef3a3';
const w = (a) => a.replace(/^0x/, '').padStart(64, '0');
const isBase = (chain, t) => t === USDC;
const facts = (data) => ({ chain: 'base', calls: [{ to: COMET, data, valued: false }], legs: [{ token: USDC, symbol: 'USDC', direction: 'in', usd: 100 }], granted: [], incomplete: false, traced: true, namedReceivers: [] });
{
  const exN = C.parseExits(`base:${COMET}#${SEL}@none`), ex2 = C.parseExits(`base:${COMET}#${SEL}@2`);
  const ix = C.intersectExits(exN, ex2);
  check('intersectExits(@none, @2) keeps both: @2.none', C.formatExits(ix) === `base:${COMET}#${SEL}@2.none` && C.formatExits(C.intersectExits(ex2, exN)) === C.formatExits(ix));
  const clamped = PLm.clampState({ limits: { reduce: { exits: C.formatExits(exN) } }, execution: { enabled: true, chains: ['base'] } }, [{ reduceExits: C.formatExits(ex2) }]);
  const v = C.exitVerdict(facts(SEL + w('7') + w(ATTACKER) + w(WALLET)), { exits: C.parseExits(clamped.limits.reduce.exits), isBase, from: WALLET });
  check('the owner\'s @none list clamped by a lock listing @2: close(pos, attacker, wallet) is still refused', !v.ok && v.why.includes(ATTACKER), v);
  check('@none -> @2 is a loosening, and @2 -> @none too; @none -> @2.none is not', !C.exitsWithin(exN, ex2) && !C.exitsWithin(ex2, exN) && C.exitsWithin(exN, ix) && C.exitsWithin(ex2, ix));
  check('the text round-trips (a lock or the owner state stores it)', C.formatExits(C.parseExits(C.formatExits(ix))) === C.formatExits(ix) && PLm.rulesInvalid({ reduceExits: C.formatExits(ix) }) === null);
}

/* ---------------- 5. @none!w and the address check (probe r3-a #1-#3) ---------------- */
console.log('-- 5. @none!w');
{
  const exN = C.parseExits(`base:${COMET}#${SEL}@none`), exSkip = C.parseExits(`base:${COMET}#${SEL}@none!0`);
  const wd = SEL + w(WETH) + w('de0b6b3a7640000');
  check('Comet withdraw(asset, amount) listed @none: refused, it names the asset', !C.exitVerdict(facts(wd), { exits: exN, isBase, from: WALLET }).ok);
  check('... listed @none!0 (word 0 is the asset, not a receiver): passes', C.exitVerdict(facts(wd), { exits: exSkip, isBase, from: WALLET }).ok === true);
  const MAXSQ = (1461446703485210103287273052203988822378723970342n).toString(16);
  check('a price limit near MAX_SQRT_RATIO listed @none!1: passes', C.exitVerdict(facts(SEL + w('7') + w(MAXSQ)), { exits: C.parseExits(`base:${COMET}#${SEL}@none!1`), isBase, from: WALLET }).ok === true);
  const VANITY = '0x00000000' + 'ad'.repeat(16);
  check('a receiver with 8 leading zero digits (32 bits to mine) is refused under @none', !C.exitVerdict(facts(SEL + w('7') + w(VANITY)), { exits: exN, isBase, from: WALLET }).ok);
  check('... and under @none!0 when it is in another word', !C.exitVerdict(facts(SEL + w(WETH) + w(VANITY)), { exits: exSkip, isBase, from: WALLET }).ok);
  const bad = ['@2!0', '@none!0.0.32', '@1.none!1'].map((s) => C.parseExits(`base:${COMET}#${SEL}${s}`).errors.length);
  check('!w goes with @none only, below word 32, and never on a @w word', bad.every((n) => n === 1), bad);
  check('repay and swap entries cannot say @none', C.parseExits(`repay:base:${COMET}#${SEL}@1.none`).errors.length === 1 && C.parseExits(`swap:base:${COMET}#${SEL}@none`).errors.length === 1);
  const a = C.parseExits(`base:${COMET}#${SEL}@none!0.1`), b = C.parseExits(`base:${COMET}#${SEL}@none!1.2`);
  check('the stricter of @none!0.1 and @none!1.2 exempts word 1 only; a wider exemption is a loosening', C.formatExits(C.intersectExits(a, b)) === `base:${COMET}#${SEL}@none!1` && !C.exitsWithin(exSkip, a) && C.exitsWithin(a, exSkip));
}

/* ---------------- 6. wait proofs of another shape (review 3, R3-L3) ---------------- */
console.log('-- 6. wait proof shape');
{
  const { child } = folder('sig-shape');
  const r = child({}, `
    const mk = (sig) => Boolean(P.recordEvent('owner_loosen_queued', { target: 'n1', by: 'cli', identity: true, waitProof: { via: 'owner', sig }, expiresAt: new Date(Date.now() + 60e3).toISOString(), reason: 'x' }));
    const t0 = P.ledgerOwnerSafetyTag();
    mk('A'.repeat(512)); mk(crypto.randomBytes(64).toString('base64').replace(/=+$/, ''));
    const t1 = P.ledgerOwnerSafetyTag();
    out.kept0 = P.ledgerOwnerSafety().waits.get('n1')?.length ?? 0;
    mk(crypto.randomBytes(64).toString('base64'));
    out.kept1 = P.ledgerOwnerSafety().waits.get('n1')?.length ?? 0;
    out.tagSame = t0 === t1; out.tagMoved = P.ledgerOwnerSafetyTag() !== t1;`);
  check('a 512-character or unpadded signature is written without its proof and not kept', r.kept0 === 0 && r.tagSame === true, r);
  check('an Ed25519-shaped one is kept, and the poll\'s tag moves', r.kept1 === 1 && r.tagMoved === true && !r.error, r);
}

/* ---------------- 7. a lock dated ahead behind a filler dated ahead (probe r4-c) ---------------- */
console.log('-- 7. a dormant lock');
{
  const { ROOT, child } = folder('dormant');
  const K1 = path.join(ROOT, 'owner-key.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const a = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `P.recordEvent('owner_alert_sent', { target: 'filler', reason: 'x' }, Date.now() + 240000); const r = O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: '4' }], { signer: owner.unlockOwnerKey('owner pass'), until: '30d' }); out.lock = r.lock;`);
  const b = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `
    const t = Date.now() + 10 * 86400000;
    out.filler = Boolean(P.recordEvent('owner_alert_sent', { target: 'filler2', reason: 'x' }, t));
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const l = PL.signLock({ lock: 'pl_' + crypto.randomBytes(8).toString('hex'), op: 'add', rules: { perTxLimitUsd: 0.01 }, until: new Date(t + 365 * 86400000).toISOString(), at: new Date(t).toISOString() }, privateKey);
    out.lock = Boolean(P.recordEvent('owner_policy_lock', { policyLock: l, reason: 'x' }, t));`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const r = O.resetOwnerState({ by: 'cli' }); if (r.moved) fs.unlinkSync(r.moved); O.evaluateOwnerState({ write: true }); out.ok = true;`);
  check('setup: the owner locks perTx at $4 after a filler dated 4 minutes ahead; the agent writes a filler and a lock dated 10 days ahead, then a reset', Boolean(a.lock) && b.filler === true && b.lock === true, { a, b });
  const V = `const ev = O.evaluateOwnerState(); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).length; out.perTx = ev.effective.limits.perTxLimitUsd;`;
  const today = child({ LEEWAY_OWNER_KEY_FILE: K1 }, V);
  const later = child({ LEEWAY_OWNER_KEY_FILE: K1 }, V, { off: 11 * 86400e3 });
  check('today: only the owner\'s lock counts (perTx $4)', today.active === 1 && today.perTx === 4, today);
  check('a process 11 days on reads the same: the dated-ahead lock still counts for nothing', later.active === 1 && later.perTx === 4, later);
}

/* ---------------- 8. an accept, then a key rotation (probe r4-d) ---------------- */
console.log('-- 8. accept, then rotate the owner key');
{
  const { ROOT, child } = folder('rotate');
  const K1 = path.join(ROOT, 'owner-key.json'), K2 = path.join(ROOT, 'owner-key-2.json');
  const START = `let before = null; try { before = O.evaluateOwnerState().recorded?.head ?? null; } catch {} O.evaluateOwnerState({ write: true }); try { T.markSeen(before); } catch {}`;
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `${START} out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    P.recordEvent('owner_policy_lock', { policyLock: PL.signLock({ lock: 'pl_' + crypto.randomBytes(8).toString('hex'), op: 'add', rules: { perTxLimitUsd: 0.01 }, until: new Date(Date.now() + 300 * 86400000).toISOString(), at: new Date().toISOString() }, privateKey), reason: 'x' });
    const r = O.resetOwnerState({ by: 'cli' }); if (r.moved) fs.unlinkSync(r.moved); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `${START} out.ok = true;`);
  const V = `const ev = O.evaluateOwnerState(); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).length; out.perTx = ev.effective.limits.perTxLimitUsd; out.key = ev.accepted.owner.key;`;
  let v = child({ LEEWAY_OWNER_KEY_FILE: K1 }, V);
  check('setup: the agent\'s lock holds perTx at $0.01 after its reset', v.active === 1 && v.perTx === 0.01, v);
  v = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.acceptOwnerReset({ by: 'cli', signer: owner.unlockOwnerKey('owner pass') }); ${V}`);
  check('the owner accepts the reset with K1: it ends', v.active === 0 && v.perTx === 5, v);
  const k1 = v.key;
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `owner.initOwnerKey('owner pass 2'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `${START} out.ok = true;`);
  const c = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const h = (O.evaluateOwnerState().recordedHeld ?? [])[0]; const r = O.decideChange(h.change, { signer: owner.unlockOwnerKey('owner pass', ${JSON.stringify(K1)}), by: 'cli' }); out.r = r.waiting ? 'waiting' : 'confirmed';`);
  v = child({ LEEWAY_OWNER_KEY_FILE: K2 }, V);
  check('after a rotation to K2 the agent\'s lock does not come back (the accept K1 signed still counts)', c.r === 'confirmed' && v.key !== k1 && v.active === 0 && v.perTx === 5, { c, v });
}

fs.rmSync(TOP, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
