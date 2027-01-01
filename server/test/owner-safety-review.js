// Owner safety review 1 regressions (1.15, docs/LOOSEN_DELAY.md, docs/POLICY_LOCK.md). Each section follows a probe of
// the hands-on review, on its own scratch state folder:
//   1. an identity wait is the confirmer's: a wait entry the agent appends for its own held key change counts for
//      nothing, and the first owner confirmation after it starts a wait of its own instead of recording the change;
//   2. an owner identity change recorded without its wait (a script with the owner passphrase, an older version) moves
//      neither the owner identity nor the limits in force: the opt-out it recorded writes nothing unprotected, a cancel of
//      it lifts no floor, a hand-written record taken without a proof loosens nothing, and a start with the owner
//      settings brings the owner state back; the same on a Telegram-only install (the agent holds the bot token);
//   3. policy locks the agent signs do not count: one signed with a key on probation, and one signed with a key it
//      appends to an owner state file a reset moved aside;
//   4. lock reads fail closed: decoy <file>.reset-* names do not hide the moved-aside file, a folder that cannot be listed
//      keeps the lock as a ceiling, and a ledger that cannot be opened keeps the locks read before in force and refuses
//      confirmations; a missing or empty ledger is still an empty one; a start while the ledger cannot be opened refuses and moves or
//      anchors nothing.
// Offline. A scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP per section; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const TOP = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-owner-safety-review-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LEEWAY_/i.test(k)));
const u = (f) => JSON.stringify(pathToFileURL(path.join(SRC, f)).href);

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${typeof extra === 'string' ? extra.slice(0, 900) : JSON.stringify(extra).slice(0, 900)}` : ''}`); if (cond) passed++; else failed++; };
const LIMITS = { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50' };
const LOOSE = { LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_HARD_CAP_USD: '10000' };

// a scratch state folder and a child runner on it; `off` (ms) moves the child's clock forward (a test's stub: the code
// never takes a time later than its clock)
function folder(tag) {
  const ROOT = path.join(TOP, tag);
  const H = path.join(ROOT, 'home');
  for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
  const BASE = { HOME: H, USERPROFILE: H, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', ...LIMITS };
  const child = (env, body, { off = 0 } = {}) => {
    const script = `
      ${off ? `{ const real = Date.now; Date.now = () => real() + ${off}; }` : ''}
      const O = await import(${u('ownerstate.js')});
      const owner = await import(${u('owner.js')});
      const P = await import(${u('policy.js')});
      const PL = await import(${u('policylock.js')});
      const T = await import(${u('ownertrust.js')});
      const crypto = await import('node:crypto');
      const fs = (await import('node:fs')).default;
      const path = await import('node:path');
      const out = {};
      try { ${body} } catch (e) { out.error = String(e?.message ?? e).slice(0, 400); }
      console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...clean, ...BASE, ...env }, encoding: 'utf8', timeout: 120000, cwd: ROOT });
    const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
    try { return JSON.parse(line); } catch { return { raw: (r.stdout + r.stderr).slice(-1500) }; }
  };
  return { ROOT, H, child };
}
const VIEW = `
  const ev = O.evaluateOwnerState();
  O.applyOwnerState(ev);
  out.effective = { perTx: ev.effective.limits.perTxLimitUsd, daily: ev.effective.limits.dailyLimitUsd, owner: ev.effective.owner.mode, delay: ev.effective.limits.loosenDelaySeconds ?? 'off' };
  out.recorded = { perTx: ev.recorded.accepted.limits.perTxLimitUsd, owner: ev.recorded.accepted.owner.mode };
  out.policy = { perTx: P.policy.perTxLimitUsd, daily: P.policy.dailyLimitUsd };
  out.identityHeld = ev.identityHeld ? ev.identityHeld.owner.mode : null;
  out.floor = Boolean(ev.identityFloor);
  out.lastKinds = O.readRecords(O.ownerStateFile).records.slice(-3).map((r) => r.kind);
`;

/* ---------------- 1. the identity wait is the confirmer's (probe p3) ---------------- */
console.log('-- 1. identity wait');
{
  const { ROOT, child } = folder('h1');
  const OK = path.join(ROOT, 'owner-key.json'), AK = path.join(ROOT, 'agent-key.json');
  const E = { LEEWAY_LOOSEN_DELAY: '1m' };
  child({ ...E, LEEWAY_OWNER_KEY_FILE: OK }, `owner.initOwnerKey('owner pass h1'); out.ok = true;`);
  const a = child({ ...E, LEEWAY_OWNER_KEY_FILE: OK }, `const ev = O.evaluateOwnerState({ write: true }); out.delay = ev.accepted.limits.loosenDelaySeconds;`);
  check('setup: an owner key anchored with a 1 minute loosen delay', a.delay === 60, a);
  child({ ...E, LEEWAY_OWNER_KEY_FILE: AK }, `owner.initOwnerKey('agent pass h1'); out.ok = true;`);
  const b = child({ ...E, LEEWAY_OWNER_KEY_FILE: AK }, `const ev = O.evaluateOwnerState({ write: true }); out.held = ev.held.map((h) => ({ change: h.change, nonce: h.nonce }));`);
  const h = b.held?.[0];
  check('setup: the agent\'s key is a held identity change', Boolean(h?.nonce), b);
  const c = child({ ...E, LEEWAY_OWNER_KEY_FILE: AK }, `
    out.written = Boolean(P.recordEvent('owner_loosen_queued', { target: ${JSON.stringify(h?.nonce)}, by: 'cli', identity: true, expiresAt: new Date(Date.now() + 60e3).toISOString(), reason: 'x' }));
    // and one "signed" with the agent's own key (not the owner key in force)
    const ak = owner.unlockOwnerKey('agent pass h1', ${JSON.stringify(AK)});
    const ev0 = O.evaluateOwnerState();
    const hh = ev0.recordedHeld.find((x) => x.nonce === ${JSON.stringify(h?.nonce)});
    const canon = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
    out.written2 = Boolean(P.recordEvent('owner_loosen_queued', { target: hh.nonce, by: 'cli', identity: true, waitProof: { via: 'owner', sig: crypto.sign(null, Buffer.from(canon(O.identityWaitPayload(hh))), ak).toString('base64') }, reason: 'x' }));
    out.waits = O.identityWaits(O.evaluateOwnerState()).length;
  `);
  check('an unsigned wait entry and one signed with the agent\'s key are written, and neither is a wait', c.written && c.written2 && c.waits === 0, c);
  // the owner's (or a thief's) first confirmation, after the delay: it starts a wait, it records nothing
  const d = child({ ...E, LEEWAY_OWNER_KEY_FILE: OK }, `
    const key = owner.unlockOwnerKey('owner pass h1');
    const n0 = O.readRecords(O.ownerStateFile).records.length;
    const r = O.decideChange(${JSON.stringify(h?.change)}, { signer: key, by: 'cli' });
    out.waiting = r.waiting ? { started: r.waiting.started } : null;
    out.recorded = O.readRecords(O.ownerStateFile).records.length - n0;
    const ev = O.evaluateOwnerState();
    out.waits = O.identityWaits(ev).length;
    out.ownerKeyInForce = ev.effective.owner.key === ev.recorded.accepted.owner.key && ev.recorded.accepted.owner.key === crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  `, { off: 65_000 });
  check('the first owner confirmation after the planted entries starts its own wait and records nothing', d.waiting?.started === true && d.recorded === 0 && d.waits === 1, d);
  check('the owner key stays the one in force', d.ownerKeyInForce === true, d);
  const e = child({ ...E, LEEWAY_OWNER_KEY_FILE: OK }, `
    const key = owner.unlockOwnerKey('owner pass h1');
    const r = O.decideChange(${JSON.stringify(h?.change)}, { signer: key, by: 'cli' });
    out.waiting = r.waiting ? { started: r.waiting.started } : null;
  `, { off: 70_000 });
  check('a second confirmation inside the owner\'s own wait is still waiting', e.waiting?.started === false, e);
}

/* ---------------- 2. an identity change recorded without its wait (probes p1, p1b) ---------------- */
for (const tg of [false, true]) {
  console.log(`-- 2. un-waited identity change${tg ? ' (Telegram-only install)' : ' (owner key)'}`);
  const { ROOT, child } = folder(tg ? 'h2tg' : 'h2');
  const TG = tg ? { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-not-a-real-token', LEEWAY_TELEGRAM_CHAT_ID: '42' } : {};
  const KEY = path.join(ROOT, 'owner-key.json');
  const OWNER = { ...LIMITS, ...TG, LEEWAY_OWNER_KEY_FILE: tg ? path.join(ROOT, 'no-key.json') : KEY, LEEWAY_LOOSEN_DELAY: '6h' };
  const AGENT = { ...LIMITS, ...TG, LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'no-key.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_LOOSEN_DELAY: '6h' };
  const AGENT_LOOSE = { ...AGENT, ...LOOSE, LEEWAY_LOOSEN_DELAY: 'off' };
  if (!tg) child(OWNER, `owner.initOwnerKey('owner pass h2'); out.ok = true;`);
  const a = child(OWNER, `const ev = O.evaluateOwnerState({ write: true }); out.owner = ev.accepted.owner.mode; out.tg = Boolean(ev.accepted.telegram);`);
  check('setup: anchored with the owner identity and a 6 hour delay', a.owner === (tg ? 'strict' : 'key') && a.tg === tg, a);
  const b = child(AGENT, `const ev = O.evaluateOwnerState({ write: true }); out.held = ev.held.map((h) => h.change);`);
  const C1 = b.held?.[0];
  check('setup: the opt-out over it is a held change', Boolean(C1), b);
  const SIGNER = tg ? `'telegram'` : `owner.unlockOwnerKey('owner pass h2')`;
  const c = child(OWNER, `
    const s = ${SIGNER};
    const r1 = O.decideChange(${JSON.stringify(C1)}, { signer: s, by: 'cli' });
    const r2 = O.decideChange(${JSON.stringify(C1)}, { signer: s, by: 'cli', now: Date.now() + 7 * 3600e3 });
    out.r1 = Boolean(r1.waiting?.started); out.r2 = r2.waiting ? 'waiting' : 'recorded';
  `);
  check('a confirmation with a time 7 hours ahead is clamped to the clock: still waiting', c.r1 === true && c.r2 === 'waiting', c);
  // a writer whose clock runs 7 hours ahead (a script, an older version's record): the record is written without the wait
  const c2 = child(OWNER, `const r = O.decideChange(${JSON.stringify(C1)}, { signer: ${SIGNER}, by: 'cli' }); out.r = r.waiting ? 'waiting' : 'recorded';`, { off: 7 * 3600e3 });
  check('setup: a confirmation by a process whose clock runs 7 hours ahead records it', c2.r === 'recorded', c2);
  let v = child(OWNER, VIEW);
  check('the un-waited opt-out is not in force: the owner identity before it is', v.recorded?.owner === 'opt-out' && v.identityHeld === (tg ? 'strict' : 'key') && v.effective.owner === (tg ? 'strict' : 'key'), v);
  v = child(AGENT_LOOSE, `O.evaluateOwnerState({ write: true }); ${VIEW}`);
  check('the agent\'s start with the opt-out and higher limits writes nothing unprotected (it is held)', !v.lastKinds.includes('unprotected') && v.lastKinds.at(-1) === 'held', v);
  check('and nothing loosens: perTx $5, daily $10, the 6 hour delay in force', v.effective.perTx === 5 && v.effective.daily === 10 && v.effective.delay === 21600 && v.policy.perTx === 5, v);
  const g = child(AGENT_LOOSE, `try { const r = O.cancelLoosening(${JSON.stringify(C1)}, { by: 'cli' }); out.cancel = r.stillHeld === true; } catch (e) { out.cancelErr = e.message.slice(0, 200); } ${VIEW}`);
  check('a cancel of the un-waited change lifts no floor (it says the hold stays)', g.cancel === true && g.effective.perTx === 5 && g.identityHeld === (tg ? 'strict' : 'key'), g);
  // the agent writes what the writer refuses: an unprotected record (taken by the fold under the recorded opt-out)
  v = child(AGENT_LOOSE, `
    const recs = O.readRecords(O.ownerStateFile).records;
    const f = O.fold(recs);
    const cur = O.configuredState();
    const r = { v: 1, at: new Date().toISOString(), kind: 'unprotected', from: f.acceptedHash, to: O.stateHash(cur), state: cur, knows: O.KNOWS };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    out.taken = O.fold(O.readRecords(O.ownerStateFile).records).accepted.limits.perTxLimitUsd;
    ${VIEW}
  `);
  check('a hand-written unprotected record the fold takes loosens nothing: perTx $5 in force', v.taken === 1000 && v.effective.perTx === 5 && v.policy.perTx === 5 && v.floor === true, v);
  // and a tightening back to the owner identity that keeps the agent's limits
  if (!tg) {
    v = child({ ...OWNER, ...LOOSE }, `
      const recs = O.readRecords(O.ownerStateFile).records;
      const f = O.fold(recs);
      const cur = { ...O.configuredState(), limits: f.accepted.limits };
      const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(cur), state: cur, knows: O.KNOWS };
      fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
      out.taken = O.fold(O.readRecords(O.ownerStateFile).records).accepted.owner.mode;
      ${VIEW}
    `);
    check('a hand-written tightening back to the owner key with the agent\'s limits: the key is back, perTx $5 stays', v.taken === 'key' && v.identityHeld === null && v.effective.perTx === 5 && v.floor === true, v);
  }
  // the owner's way back: a start with the owner settings
  v = child(OWNER, `O.evaluateOwnerState({ write: true }); ${VIEW}`);
  check('a start with the owner settings records them: nothing held back, perTx $5', v.identityHeld === null && v.floor === false && v.effective.perTx === 5 && v.recorded.perTx === 5, v);
}

/* ---------------- 3. locks the agent signs (probe p4) ---------------- */
const LOCK_BY = (keyFile, pass) => `
  const key = owner.unlockOwnerKey(${JSON.stringify(pass)}, ${JSON.stringify(keyFile)});
  const body = PL.signLock({ lock: 'pl_' + crypto.randomBytes(8).toString('hex'), op: 'add', rules: { perTxLimitUsd: 0.01, dailyLimitUsd: 0.01 }, until: new Date(Date.now() + 300 * 864e5).toISOString(), at: new Date().toISOString() }, key);
  out.written = Boolean(P.recordEvent('owner_policy_lock', { policyLock: body, reason: 'agent lock' }));
  try { O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: '0.01' }], { signer: key, until: '300d' }); out.cli = 'accepted'; } catch (err) { out.cli = 'refused'; }
`;
const LOCK_VIEW = `const ev = O.evaluateOwnerState(); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).length; out.perTx = ev.effective.limits.perTxLimitUsd; out.problems = (ev.locks?.problems ?? []).map((p) => p.why);`;
console.log('-- 3. locks signed by the agent');
{
  const { ROOT, child } = folder('m2a');
  const AK = path.join(ROOT, 'agent-key.json'), OK = path.join(ROOT, 'owner-key.json'), NONE = path.join(ROOT, 'none.json');
  child({ LEEWAY_OWNER_KEY_FILE: NONE }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: AK }, `owner.initOwnerKey('agent pass'); out.ok = true;`);
  const b = child({ LEEWAY_OWNER_KEY_FILE: AK }, `const ev = O.evaluateOwnerState({ write: true }); out.probation = T.ownerTrust({ records: ev.records }).probation;`);
  check('setup: the agent\'s key is adopted on probation', b.probation === true, b);
  const c = child({ LEEWAY_OWNER_KEY_FILE: AK }, LOCK_BY(AK, 'agent pass'));
  check('a lock it signs by hand is written (the CLI refuses it)', c.written === true && c.cli === 'refused', c);
  let v = child({ LEEWAY_OWNER_KEY_FILE: AK }, LOCK_VIEW);
  check('a lock signed with a key on probation does not count', v.active === 0 && v.perTx === 5 && v.problems.some((p) => /not signed with an owner key/.test(p)), v);
  child({ LEEWAY_OWNER_KEY_FILE: NONE }, `O.resetOwnerState({ by: 'cli' }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  v = child({ LEEWAY_OWNER_KEY_FILE: OK }, LOCK_VIEW);
  check('nor after the owner\'s reset (read back from the moved-aside file)', v.active === 0 && v.perTx === 5, v);
}
{
  const { ROOT, child } = folder('m2b');
  const AK = path.join(ROOT, 'agent-key.json'), OK = path.join(ROOT, 'owner-key.json'), NONE = path.join(ROOT, 'none.json');
  child({ LEEWAY_OWNER_KEY_FILE: NONE }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: NONE }, `O.resetOwnerState({ by: 'cli' }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: AK }, `owner.initOwnerKey('agent pass'); out.ok = true;`);
  const c1 = child({ LEEWAY_OWNER_KEY_FILE: AK }, `
    const dir = path.dirname(O.ownerStateFile);
    const n = fs.readdirSync(dir).find((x) => x.startsWith(path.basename(O.ownerStateFile) + '.reset-'));
    const f = path.join(dir, n);
    const g = O.fold(O.readRecords(f).records);
    const A = crypto.createPublicKey(owner.unlockOwnerKey('agent pass', ${JSON.stringify(AK)})).export({ format: 'der', type: 'spki' }).toString('base64');
    const s = { ...g.accepted, owner: { mode: 'key', key: A } };
    fs.appendFileSync(f, JSON.stringify({ v: 1, at: new Date().toISOString(), kind: 'adopted', from: g.acceptedHash, to: O.stateHash(s), state: s, knows: O.KNOWS }) + '\\n');
    out.keyInHistory = O.fold(O.readRecords(f).records).history.some((h) => h.key === A);
  `);
  check('setup: the agent appends an adoption of its key to the moved-aside file', c1.keyInHistory === true, c1);
  child({ LEEWAY_OWNER_KEY_FILE: AK }, LOCK_BY(AK, 'agent pass'));
  const v = child({ LEEWAY_OWNER_KEY_FILE: OK }, LOCK_VIEW);
  check('a record appended after the last head the ledger recorded adds no key: the lock does not count', v.active === 0 && v.perTx === 5, v);
}

/* ---------------- 4. lock reads fail closed (probe p6) ---------------- */
console.log('-- 4. lock reads');
{
  const { ROOT, H, child } = folder('l2');
  const K1 = path.join(ROOT, 'owner-key.json'), K2 = path.join(ROOT, 'owner-key-2.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const l = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const key = owner.unlockOwnerKey('owner pass'); const r = O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: '2' }], { signer: key, until: '30d' }); out.lock = r.lock;`);
  check('setup: the owner locks perTx at $2', Boolean(l.lock), l);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.resetOwnerState({ by: 'cli' }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `owner.initOwnerKey('owner pass 2'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  let v = child({ LEEWAY_OWNER_KEY_FILE: K2 }, LOCK_VIEW);
  check('after the reset the lock holds', v.active === 1 && v.perTx === 2, v);
  const dir = path.join(H, '.leeway-mcp');
  const base = fs.readdirSync(dir).find((n) => /\.reset-\d+$/.test(n)).replace(/\.reset-\d+$/, '');
  for (let i = 0; i < 70; i++) fs.writeFileSync(path.join(dir, `${base}.reset-0${String(i).padStart(3, '0')}`), '');
  v = child({ LEEWAY_OWNER_KEY_FILE: K2 }, LOCK_VIEW);
  check('70 decoy names that sort first do not hide the moved-aside file: the lock holds', v.active === 1 && v.perTx === 2, v);
  // the file under another name: found by the listing (every name)
  const genuine = fs.readdirSync(dir).find((n) => /\.reset-[1-9]\d+$/.test(n));
  fs.renameSync(path.join(dir, genuine), path.join(dir, `${base}.reset-zz-moved`));
  v = child({ LEEWAY_OWNER_KEY_FILE: K2 }, LOCK_VIEW);
  check('the moved-aside file under another name is still found: the lock holds', v.active === 1 && v.perTx === 2, v);
  // a read error: the folder cannot be listed. The lock holds, as a ceiling whose key cannot be checked (review 3, R3-M1:
  // a moved-aside file or folder that cannot be read refuses no confirmation), and doctor names the error
  v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '9' }, `
    O.evaluateOwnerState({ write: true });
    const ev0 = O.evaluateOwnerState();
    out.before = (ev0.locks?.locks ?? []).filter((l) => l.active).length;
    const real = fs.readdirSync;
    fs.readdirSync = (p, ...a) => { if (String(p).includes('.leeway-mcp')) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } return real(p, ...a); };
    const ev = O.evaluateOwnerState();
    out.unknown = Boolean(ev.locks?.unknown); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).length; out.unverified = (ev.locks?.locks ?? []).filter((l) => l.active && l.unverifiedKey).length; out.perTx = ev.effective.limits.perTxLimitUsd;
    out.problem = (ev.locks?.problems ?? []).some((p) => /cannot be listed \\(EACCES\\)/.test(p.why));
    fs.readdirSync = real;
  `);
  check('a folder that cannot be listed: the lock holds (perTx $2) as a ceiling, the locks are not unknown, and a problem names the error', v.before === 1 && v.unknown === false && v.active === 1 && v.unverified === 1 && v.perTx === 2 && v.problem === true, v);
  // the ledger itself cannot be opened (a permission error; on Windows also a file another program holds open): a read
  // error, never an empty ledger. The owner readers throw, the owner state is not evaluated (a running server keeps what
  // it applied, a start refuses), a confirmation is refused, and nothing is written to the owner state
  const LEDGER = path.join(H, '.leeway-mcp', 'ledger.jsonl');
  v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '9' }, `
    const ev0 = O.evaluateOwnerState();
    out.before = (ev0.locks?.locks ?? []).filter((l) => l.active).length;
    const h = ev0.recordedHeld[0];
    const n0 = O.readRecords(O.ownerStateFile).records.length;
    const real = fs.openSync;
    fs.openSync = function (p, ...a) { if (path.resolve(String(p)) === path.resolve(${JSON.stringify(LEDGER)})) { const e = new Error('EACCES: permission denied, open'); e.code = 'EACCES'; throw e; } return real.call(this, p, ...a); };
    try { P.ledgerOwnerSafety(); out.safety = 'read'; } catch (e) { out.safety = e.message.slice(0, 200); }
    try { P.ledgerOwnerTrust(); out.trust = 'read'; } catch (e) { out.trust = e.message.slice(0, 200); }
    try { O.evaluateOwnerState(); out.evaluate = 'evaluated'; } catch (e) { out.evaluate = e.message.slice(0, 200); }
    try { O.decideChange(h.change, { signer: owner.unlockOwnerKey('owner pass 2', ${JSON.stringify(K2)}), by: 'cli' }); out.confirm = 'confirmed'; } catch (e) { out.confirm = e.message.slice(0, 160); }
    fs.openSync = real;
    out.written = O.readRecords(O.ownerStateFile).records.length - n0;
    const ev2 = O.evaluateOwnerState();
    out.after = { unknown: ev2.locks?.unknown ?? null, active: (ev2.locks?.locks ?? []).filter((l) => l.active).length, perTx: ev2.effective.limits.perTxLimitUsd, held: ev2.recordedHeld.some((x) => x.change === h.change) };
  `);
  check('a ledger that cannot be opened is a read error for the owner readers, not an empty ledger', /cannot be read \(EACCES\)/.test(String(v.safety)) && /cannot be read \(EACCES\)/.test(String(v.trust)), v);
  check('... the owner state is not evaluated on it, and a confirmation is refused with nothing written', v.before === 1 && /EACCES/.test(String(v.evaluate)) && v.confirm !== 'confirmed' && v.written === 0, v);
  check('... readable again: the lock holds (perTx $2) and the change is still held', v.after?.unknown === null && v.after?.active === 1 && v.after?.perTx === 2 && v.after?.held === true, v.after);
  // a missing or empty ledger is still an empty one (a first start)
  const e = folder('l2-empty');
  const w = e.child({}, `
    try { out.missing = P.ledgerOwnerSafety().locks.length; } catch (x) { out.missing = x.message; }
    fs.mkdirSync(path.join(${JSON.stringify(e.H)}, '.leeway-mcp'), { recursive: true });
    fs.writeFileSync(path.join(${JSON.stringify(e.H)}, '.leeway-mcp', 'ledger.jsonl'), '');
    try { out.empty = P.ledgerOwnerSafety().locks.length; } catch (x) { out.empty = x.message; }
  `);
  check('a missing or empty ledger still reads as an empty one (no error)', w.missing === 0 && w.empty === 0, w);
}
{
  // a start while the ledger cannot be opened (probe os-probe): it reads no owner state heads, so it took the owner state
  // for one the ledger never recorded, moved it aside and anchored the settings it started with (the held loosening in
  // force, and every later start refused). Now it refuses: nothing is moved or anchored, and the next start is as before
  const { ROOT, H, child } = folder('l2-start');
  const K = path.join(ROOT, 'owner-key.json');
  const LEDGER = path.join(H, '.leeway-mcp', 'ledger.jsonl');
  child({ LEEWAY_OWNER_KEY_FILE: K }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const held = child({ LEEWAY_OWNER_KEY_FILE: K, LEEWAY_PER_TX_LIMIT_USD: '9' }, `const ev = O.evaluateOwnerState({ write: true }); out.held = ev.recordedHeld.length; out.perTx = ev.effective.limits.perTxLimitUsd;`);
  check('setup: a raised perTx ($9) is held, $5 in force', held.held === 1 && held.perTx === 5, held);
  const dir = path.join(H, '.leeway-mcp');
  const files0 = fs.readdirSync(dir).sort().join(','), state0 = fs.readFileSync(path.join(dir, 'ledger.owner.jsonl'), 'utf8');
  const st = child({ LEEWAY_OWNER_KEY_FILE: K, LEEWAY_PER_TX_LIMIT_USD: '9' }, `
    const real = fs.openSync;
    fs.openSync = function (p, ...a) { if (path.resolve(String(p)) === path.resolve(${JSON.stringify(LEDGER)})) { const e = new Error('EACCES: permission denied, open'); e.code = 'EACCES'; throw e; } return real.call(this, p, ...a); };
    try { const ev = O.evaluateOwnerState({ write: true }); out.started = { perTx: ev.effective.limits.perTxLimitUsd, warnings: ev.warnings }; } catch (e) { out.refused = e.message.slice(0, 200); }
  `);
  check('a start while the ledger cannot be opened refuses (it names the error)', /EACCES/.test(String(st.refused)) && !st.started, st);
  check('... and moves nothing aside and anchors nothing (the owner state file and the folder are as they were)', fs.readdirSync(dir).sort().join(',') === files0 && fs.readFileSync(path.join(dir, 'ledger.owner.jsonl'), 'utf8') === state0, fs.readdirSync(dir));
  const after = child({ LEEWAY_OWNER_KEY_FILE: K, LEEWAY_PER_TX_LIMIT_USD: '9' }, `const ev = O.evaluateOwnerState({ write: true }); out.held = ev.recordedHeld.length; out.perTx = ev.effective.limits.perTxLimitUsd; out.accepted = ev.accepted.limits.perTxLimitUsd;`);
  check('the next start with the ledger readable: $5 in force, the $9 change still held', after.perTx === 5 && after.accepted === 5 && after.held === 1, after);
}

fs.rmSync(TOP, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
