// Policy locks (1.15, docs/POLICY_LOCK.md, src/policylock.js): an owner-signed, append-only ledger entry that says a
// setting cannot be loosened before a date, not even by the owner. Covered here:
//   1. the rules: what each lockable setting locks (the value now, or a ceiling), what cannot be locked, the date;
//   2. the clamp: numbers, lists (routers, chains, exits), the delay floor, the approval rule, a ceiling below the value
//      in force, several locks at once;
//   3. the entries: signed and verified, a key outside the owner-state history ignored, a rotated key still counts,
//      `extend` only moves the date later, other rules or a forged signature ignored, a second add ignored;
//   4. the held change: one that loosens a locked setting past its ceiling is LOCKED (heldLine, Telegram has no Confirm
//      button) and refused by decideChange, the owner key too; a raise within an explicit ceiling, and a change that
//      leaves a locked setting as it is, are not; after the date it is confirmable;
//   5. in process on a scratch state folder: addPolicyLock with the owner key (refused without one, or for another key),
//      the state in force clamped, extendPolicyLock, a lock the agent wrote with its own key ignored (doctor `!` row),
//      `lock list` (text and --json), `lock add` refused without a terminal, a Leeway Verified statement with
//      limits.locks (addresses hashed unless --disclose lists) and its summary line, the shape check.
// Offline. A scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-lock-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
const HOME = path.join(ROOT, 'home');
for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const BASE_ENV = { HOME, USERPROFILE: HOME, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'), TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,base', LEEWAY_TRADE_ROUTERS: 'base:0x6131b5fae19ea4f9d964eac0408e4408b66337b5', LEEWAY_VERIFIED_DIR: path.join(ROOT, 'verified') };
Object.assign(process.env, BASE_ENV);

let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${typeof extra === 'string' ? extra.slice(0, 700) : JSON.stringify(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const throws = (f, re) => { try { f(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

const PL = await import('../src/policylock.js');
const owner = await import('../src/owner.js');
const O = await import('../src/ownerstate.js');
const P = await import('../src/policy.js');
const K = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', R2 = '0x2626664c2603336e57b271c5c0b26f421741e481';
const DAY = 86_400_000;
const st = (extra = {}, ex = { enabled: true, chains: ['base', 'base-sepolia'] }) => ({ v: 1, owner: { mode: 'key', key: 'K' }, telegram: null, limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, requireApproval: true, allowlist: [], denylist: [], counterpartyLimits: {}, newRecipient: 'off', ...extra }, execution: ex });

// 1. the rules
{
  const S = st({ trading: { routers: `base:${K}`, maxLossPct: 3 }, loosenDelaySeconds: 21600 });
  const r = PL.rulesFor([{ name: 'LEEWAY_PER_TX_LIMIT_USD' }, { name: 'LEEWAY_DAILY_LIMIT_USD', value: '40' }, { name: 'LEEWAY_TRADE_ROUTERS' }, { name: 'LEEWAY_EXECUTION_CHAINS' }, { name: 'LEEWAY_LOOSEN_DELAY' }, { name: 'LEEWAY_REDUCE_EXITS' }], S);
  check('rulesFor: a setting alone locks its value now; NAME=<value> a ceiling', r.perTxLimitUsd === 25 && r.dailyLimitUsd === 40 && r.trading.routers === `base:${K}` && JSON.stringify(r.execution) === '{"enabled":true,"chains":["base","base-sepolia"]}' && r.loosenDelaySeconds === 21600 && r.reduceExits === 'none', r);
  check('rulesFor: an unset trading setting, the delay off, an unknown setting, a value that is not a number: refused', throws(() => PL.rulesFor([{ name: 'LEEWAY_TRADE_TOKEN_CAPS' }], S), /not set/) && throws(() => PL.rulesFor([{ name: 'LEEWAY_LOOSEN_DELAY' }], st()), /off/) && throws(() => PL.rulesFor([{ name: 'LEEWAY_ALLOWLIST' }], S), /cannot be locked/) && throws(() => PL.rulesFor([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: 'lots' }], S), /not a number/));
  const all = PL.rulesFor([{ name: 'all' }], S);
  check('rulesFor all: every lockable setting that is set, at its value now', all.perTxLimitUsd === 25 && all.hardCapUsd === 500 && all.requireApproval === true && all.trading.maxLossPct === 3 && !('tokens' in all.trading) && all.loosenDelaySeconds === 21600, all);
  check('rulesFor: LEEWAY_REQUIRE_APPROVAL locks it on; off now needs =true', PL.rulesFor([{ name: 'LEEWAY_REQUIRE_APPROVAL' }], S).requireApproval === true && throws(() => PL.rulesFor([{ name: 'LEEWAY_REQUIRE_APPROVAL' }], st({ requireApproval: false })), /=true/) && PL.rulesFor([{ name: 'LEEWAY_REQUIRE_APPROVAL', value: 'true' }], st({ requireApproval: false })).requireApproval === true);
  check('rulesInvalid: rules Leeway never writes', Boolean(PL.rulesInvalid({})) && Boolean(PL.rulesInvalid({ perTxLimitUsd: -1 })) && Boolean(PL.rulesInvalid({ allowlist: [] })) && Boolean(PL.rulesInvalid({ requireApproval: false })) && Boolean(PL.rulesInvalid({ loosenDelaySeconds: 5 })) && !PL.rulesInvalid(r));
  const now = Date.parse('2026-12-30T12:00:00Z');
  check('parseUntil: YYYY-MM-DD (the start of that day UTC), an ISO time with its zone, <N>d', PL.parseUntil('2027-03-01', now) === '2027-03-01T00:00:00.000Z' && PL.parseUntil('2027-01-02T10:00:00Z', now) === '2027-01-02T10:00:00.000Z' && PL.parseUntil('30d', now) === new Date(now + 30 * DAY).toISOString());
  check('parseUntil: the past, more than 366 days ahead, or not a date: refused', throws(() => PL.parseUntil('2026-01-01', now), /future/) && throws(() => PL.parseUntil('400d', now), /366/) && throws(() => PL.parseUntil('next week', now), /not a date/) && throws(() => PL.parseUntil('2027-01-02 10:00', now), /not a date/));
}

// 2. the clamp
{
  const S = st({ perTxLimitUsd: 30, trading: { routers: `base:${K},base:${R2}`, tokens: 'base:native=50' }, reduce: { exits: `base:${K}#0x12345678` }, requireApproval: false });
  const c = PL.clampState(S, [{ perTxLimitUsd: 25, dailyLimitUsd: 100 }, { trading: { routers: `base:${K}` }, execution: { enabled: true, chains: ['base-sepolia'] }, loosenDelaySeconds: 3600, reduceExits: 'none', requireApproval: true }]);
  check('clamp: a number above its ceiling comes down; one below stays', c.limits.perTxLimitUsd === 25 && c.limits.dailyLimitUsd === 50, c.limits);
  check('clamp: routers intersected, the token caps kept, no chain outside the lock, the delay at least the floor, no exit, approval on', c.limits.trading.routers === `base:${K}` && c.limits.trading.tokens === 'base:native=50' && JSON.stringify(c.execution) === '{"enabled":true,"chains":["base-sepolia"]}' && c.limits.loosenDelaySeconds === 3600 && (!c.limits.reduce || c.limits.reduce.exits === 'none') && c.limits.requireApproval === true, c);
  const off = PL.clampState(st(), [{ execution: { enabled: false, chains: [] } }]);
  check('clamp: execution locked off stays off', off.execution.enabled === false && off.execution.chains.length === 0);
  check('clamp: no lock changes nothing', PL.clampState(S, []) === S);
}

// 3. the entries
const kp = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { pub: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), priv: privateKey }; };
{
  const A = kp(), B = kp(), X = kp();
  const at = '2026-12-30T12:00:00.000Z', id = 'pl_0123456789abcdef';
  const rules = { perTxLimitUsd: 25 };
  const add = { ...PL.signLock({ lock: id, op: 'add', rules, until: '2027-03-01T00:00:00.000Z', at }, A.priv), seq: 1 };
  const now = Date.parse('2027-01-15T00:00:00Z');
  const v1 = PL.locksOf([add], new Set([A.pub]), now);
  check('locksOf: a signed add by an owner key of the history counts, active before its date', v1.locks.length === 1 && v1.locks[0].active && v1.locks[0].until === '2027-03-01T00:00:00.000Z' && !v1.problems.length, v1);
  check('locksOf: after its date it is not active', PL.locksOf([add], new Set([A.pub]), Date.parse('2027-03-02T00:00:00Z')).locks[0].active === false);
  const v2 = PL.locksOf([add], new Set([B.pub]), now);
  check('locksOf: a key outside the owner-state history: ignored, a problem', v2.locks.length === 0 && /not signed with an owner key/.test(v2.problems[0]?.why), v2);
  check('locksOf: a rotated key still counts (the old key is in the history)', PL.locksOf([add], new Set([B.pub, A.pub]), now).locks.length === 1);
  const forged = { ...add, rules: { perTxLimitUsd: 1000 } };
  check('locksOf: rules changed after signing: the signature fails, ignored', PL.locksOf([forged], new Set([A.pub]), now).locks.length === 0);
  const ext = (until, r = rules, k = A.priv) => ({ ...PL.signLock({ lock: id, op: 'extend', rules: r, until, at: '2027-01-01T00:00:00.000Z' }, k), seq: 2 });
  check('extend: a later date moves it', PL.locksOf([add, ext('2027-06-01T00:00:00.000Z')], new Set([A.pub]), now).locks[0].until === '2027-06-01T00:00:00.000Z');
  check('extend: an earlier date changes nothing (the latest wins)', PL.locksOf([add, ext('2027-01-20T00:00:00.000Z')], new Set([A.pub]), now).locks[0].until === '2027-03-01T00:00:00.000Z');
  const vo = PL.locksOf([add, ext('2027-06-01T00:00:00.000Z', { perTxLimitUsd: 1000 })], new Set([A.pub]), now);
  check('extend: other rules are ignored (a problem), the lock keeps its own', vo.locks[0].until === '2027-03-01T00:00:00.000Z' && vo.locks[0].rules.perTxLimitUsd === 25 && /other rules/.test(vo.problems[0]?.why), vo);
  const add2 = { ...PL.signLock({ lock: id, op: 'add', rules: { perTxLimitUsd: 1000 }, until: '2027-12-01T00:00:00.000Z', at }, A.priv), seq: 3 };
  check('a second add with the same id is ignored', PL.locksOf([add, add2], new Set([A.pub]), now).locks[0].rules.perTxLimitUsd === 25);
  const far = { ...PL.signLock({ lock: 'pl_fedcba9876543210', op: 'add', rules, until: '2029-01-01T00:00:00.000Z', at }, A.priv), seq: 4 };
  check('a date more than 366 days after signing is ignored', PL.locksOf([far], new Set([A.pub]), now).locks.length === 0);
  check('rulesText says what a lock holds', /LEEWAY_PER_TX_LIMIT_USD <= 25/.test(PL.rulesText(rules)) && /LEEWAY_EXECUTION off/.test(PL.rulesText({ execution: { enabled: false, chains: [] } })));
  void X;
}

// 4. the held change against locks (pure)
{
  const acc = st({ perTxLimitUsd: 25 });
  const locks = [{ id: 'pl_0123456789abcdef', until: '2027-03-01T00:00:00.000Z', rules: { perTxLimitUsd: 25 }, active: true }];
  check('lockedItems: a raise of a locked setting is LOCKED', PL.lockedItems(acc, st({ perTxLimitUsd: 30 }), locks, O.looser)[0]?.items.some((i) => /^LEEWAY_PER_TX_LIMIT_USD 25 -> 30/.test(i)));
  check('lockedItems: another setting raised is not', PL.lockedItems(acc, st({ dailyLimitUsd: 80 }), locks, O.looser).length === 0);
  const ceil = [{ ...locks[0], rules: { perTxLimitUsd: 40 } }];
  check('lockedItems: a raise within an explicit ceiling is not; past it is', PL.lockedItems(acc, st({ perTxLimitUsd: 35 }), ceil, O.looser).length === 0 && PL.lockedItems(acc, st({ perTxLimitUsd: 45 }), ceil, O.looser).length === 1);
  const low = [{ ...locks[0], rules: { perTxLimitUsd: 10 } }];
  check('lockedItems: a ceiling below the value in force does not block an unrelated change (the clamp handles it)', PL.lockedItems(acc, st({ dailyLimitUsd: 80 }), low, O.looser).length === 0);
  const ch = [{ ...locks[0], rules: { execution: { enabled: true, chains: ['base-sepolia'] } } }];
  check('lockedItems: a chain added to a locked chain list is LOCKED', PL.lockedItems(st({}, { enabled: true, chains: ['base-sepolia'] }), st({}, { enabled: true, chains: ['base-sepolia', 'base'] }), ch, O.looser).length === 1);
}

// 5. in process, on the scratch state folder
const PASS = 'correct horse battery staple';
const cli = (args, env = {}) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...process.env, ...BASE_ENV, ...env }, encoding: 'utf8', timeout: 60000 });
{
  // no owner key anchored (another scratch HOME): a lock is refused
  const H2 = path.join(ROOT, 'home2');
  fs.mkdirSync(H2, { recursive: true });
  const script = `
    const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
    const crypto = await import('node:crypto');
    O.evaluateOwnerState({ write: true });
    let r0 = null;
    try { O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD' }], { signer: crypto.generateKeyPairSync('ed25519').privateKey, until: '30d' }); } catch (e) { r0 = e.message; }
    console.log('RESULT ' + JSON.stringify(r0));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...BASE_ENV, HOME: H2, USERPROFILE: H2, LEEWAY_UNKEYED_OWNER: '' }, encoding: 'utf8', timeout: 120000 });
  const r0 = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
  check('no owner key anchored: a lock is refused (Telegram cannot sign one either)', /no owner key is anchored/.test(r0), r.stdout + r.stderr.slice(-800));
}
owner.initOwnerKey(PASS);
{
  // the modules read the owner key at import: a child process does the keyed part, with the key file in the scratch HOME
  const script = `
    const owner = await import(${JSON.stringify(new URL('../src/owner.js', import.meta.url).href)});
    const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
    const PL = await import(${JSON.stringify(new URL('../src/policylock.js', import.meta.url).href)});
    const P = await import(${JSON.stringify(new URL('../src/policy.js', import.meta.url).href)});
    const V = await import(${JSON.stringify(new URL('../src/verified.js', import.meta.url).href)});
    const core = await import(${JSON.stringify(new URL('../src/verified-core.js', import.meta.url).href)});
    const crypto = await import('node:crypto');
    const fs = await import('node:fs');
    const out = {};
    const key = owner.unlockOwnerKey(${JSON.stringify(PASS)});
    const ev0 = O.evaluateOwnerState({ write: true });
    out.anchoredKey = ev0.accepted.owner.mode;
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    try { O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD' }], { signer: other, until: '30d' }); } catch (e) { out.otherKey = e.message; }
    const a = O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: '20' }, { name: 'LEEWAY_EXECUTION_CHAINS' }, { name: 'LEEWAY_TRADE_ROUTERS' }], { signer: key, until: '30d' });
    out.add = a;
    const ev1 = O.evaluateOwnerState();
    out.eff1 = { perTx: ev1.effective.limits.perTxLimitUsd, chains: ev1.effective.execution.chains, locks: ev1.locks.locks.length, problems: ev1.locks.problems.length };
    // a held raise of the locked per-tx limit
    const f = O.fold(O.readRecords(O.ownerStateFile).records);
    const RAISE = { ...f.accepted, limits: { ...f.accepted.limits, perTxLimitUsd: 30 } };
    const h = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(RAISE)), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to: O.stateHash(RAISE), state: RAISE, knows: O.KNOWS, items: O.looser(f.accepted, RAISE) };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(h) + '\\n');
    const ev2 = O.evaluateOwnerState();
    const hv = ev2.recordedHeld.find((x) => x.change === h.change);
    out.locked = hv?.locked ?? null;
    out.heldLine = O.heldLine(hv);
    try { O.decideChange(h.change, { signer: key, by: 'cli' }); out.confirmed = true; } catch (e) { out.refused = e.message; }
    const TG = await import(${JSON.stringify(new URL('../src/telegram.js', import.meta.url).href)});
    out.tgButtons = TG.ownerChangeMessage(hv).reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    const later = Date.parse(a.until) + 1000;
    const ev3 = O.evaluateOwnerState({ now: later });
    out.afterDate = { locked: ev3.recordedHeld.find((x) => x.change === h.change)?.locked ?? null, active: ev3.locks.locks.filter((l) => l.active).length };
    // extend: later only
    try { O.extendPolicyLock(a.lock, { signer: key, until: '10d' }); } catch (e) { out.extendEarlier = e.message; }
    out.extend = O.extendPolicyLock(a.lock, { signer: key, until: '60d' });
    // the agent appends a lock with its own key: ignored
    const fake = PL.signLock({ lock: 'pl_aaaaaaaaaaaaaaaa', op: 'add', rules: { perTxLimitUsd: 0 }, until: new Date(Date.now() + 5 * 86400000).toISOString(), at: new Date().toISOString() }, other);
    out.fakeWritten = Boolean(P.recordEvent('owner_policy_lock', { policyLock: fake }));
    const ev4 = O.evaluateOwnerState();
    out.eff4 = { perTx: ev4.effective.limits.perTxLimitUsd, problems: ev4.locks.problems.map((p) => p.why) };
    // Leeway Verified
    const s1 = await V.buildStatement({});
    out.stmt = s1.payload.limits.locks;
    out.summary = core.summarize(s1.payload);
    const s2 = await V.buildStatement({ disclose: 'lists' });
    out.stmtLists = s2.payload.limits.locks;
    const iss = await V.issueStatement({ signer: key, expires: '7d', disclose: '' });
    out.shape = core.shapeErrors(iss.envelope);
    out.bad = core.shapeErrors({ ...iss.envelope, payload: { ...iss.envelope.payload, limits: { ...iss.envelope.payload.limits, locks: [{ id: 'x' }] } } });
    console.log('RESULT ' + JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...BASE_ENV, LEEWAY_OWNER_KEY_FILE: owner.ownerKeyFile }, encoding: 'utf8', timeout: 120000, cwd: path.join(HERE, '..') });
  const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
  let o = null;
  try { o = JSON.parse(line); } catch { o = null; }
  check('child: the keyed part ran', Boolean(o), (r.stdout + r.stderr).slice(-2000));
  if (o) {
    check('a lock signed with a key that is not the anchored owner key: refused', /is not the anchored owner key/.test(o.otherKey ?? ''), o.otherKey);
    check('addPolicyLock: written with its rules and date', /^pl_[0-9a-f]{16}$/.test(o.add.lock) && o.add.rules.perTxLimitUsd === 20 && Array.isArray(o.add.rules.execution?.chains) && o.add.rules.trading?.routers === `base:${K}` && o.add.seq > 0, o.add);
    check('the state in force is clamped at once (a ceiling below the value in force)', o.eff1.perTx === 20 && o.eff1.locks === 1 && o.eff1.problems === 0, o.eff1);
    check('a held raise of the locked setting is LOCKED (heldLine names the lock and its date)', o.locked?.length === 1 && o.locked[0].lock === o.add.lock && /LOCKED: lock pl_[0-9a-f]{16} holds LEEWAY_PER_TX_LIMIT_USD until/.test(o.heldLine), o.heldLine);
    check('decideChange refuses it, with the owner key', !o.confirmed && /not confirmed: LOCKED/.test(o.refused ?? ''), o.refused);
    check('Telegram: no Confirm button for a locked change', !o.tgButtons.some((b) => /^oc:/.test(b)) && o.tgButtons.some((b) => /^ox:/.test(b)), o.tgButtons);
    check('after the date: not locked, nothing active', o.afterDate.locked === null && o.afterDate.active === 0, o.afterDate);
    check('extend: an earlier date is refused; a later one is written', /must be later/.test(o.extendEarlier ?? '') && o.extend.until > o.add.until && o.extend.was === o.add.until, [o.extendEarlier, o.extend]);
    check('a lock the agent wrote with its own key: ignored (the limit stays), listed as a problem', o.fakeWritten && o.eff4.perTx === 20 && o.eff4.problems.some((w) => /not signed with an owner key/.test(w)), o.eff4);
    const sl = o.stmt?.[0];
    check('Verified: limits.locks carries the lock, its date (extended) and its rules by setting name', o.stmt?.length === 1 && sl.id === o.add.lock && sl.until === o.extend.until && sl.rules.LEEWAY_PER_TX_LIMIT_USD === 20, o.stmt);
    check('Verified: an address list is hashed unless --disclose lists', /^sha256:[0-9a-f]{64}$/.test(sl?.rules.LEEWAY_TRADE_ROUTERS) && o.stmtLists?.[0]?.rules.LEEWAY_TRADE_ROUTERS === `base:${K}`, [sl, o.stmtLists]);
    check('Verified: the summary line says "locked until"', /locked until \d{4}-\d\d-\d\d: LEEWAY_PER_TX_LIMIT_USD <= 20/.test(o.summary), o.summary);
    check('Verified: the issued statement passes the shape check; a malformed limits.locks does not', o.shape.length === 0 && o.bad.some((x) => /limits\.locks/.test(x)), [o.shape, o.bad]);
  }
  const env = { LEEWAY_OWNER_KEY_FILE: owner.ownerKeyFile };
  const ls = cli(['lock', 'list'], env);
  check('lock list: IN FORCE with the date and rules, and the ignored entry', ls.status === 0 && /IN FORCE pl_[0-9a-f]{16} until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(extended 1x\): LEEWAY_PER_TX_LIMIT_USD <= 20/.test(ls.stdout) && /IGNORED pl_aaaaaaaaaaaaaaaa/.test(ls.stdout), ls.stdout + ls.stderr);
  const lj = cli(['lock', 'list', '--json'], env);
  let j = null;
  try { j = JSON.parse(lj.stdout); } catch { j = null; }
  check('lock list --json', j && j.locks.length === 1 && j.locks[0].active === true && j.problems.length === 1, lj.stdout.slice(0, 600));
  const la = cli(['lock', 'add', 'LEEWAY_DAILY_LIMIT_USD', '--until', '30d'], env);
  check('lock add without a terminal: refused, nothing written', la.status !== 0 && /terminal only/.test(la.stderr), la.stderr);
  const lu = cli(['lock', 'add', 'LEEWAY_DAILY_LIMIT_USD'], env);
  check('lock add without --until: usage', lu.status !== 0 && /--until/.test(lu.stderr), lu.stderr);
  const dr = cli(['doctor'], env);
  const out = dr.stdout + dr.stderr;
  check('doctor: a policy lock row per lock in force, and a ! row for the ignored entry', /policy lock[^\n]*pl_[0-9a-f]{16} until [^\n]*LEEWAY_PER_TX_LIMIT_USD <= 20[^\n]*not loosened before then/.test(out) && /policy lock[^\n]*pl_aaaaaaaaaaaaaaaa[^\n]*not signed with an owner key/.test(out), out.slice(-3500));
}

// 6. an owner-state reset does not end a lock: after a reset and an anchor with another owner key, the lock signed with
// the key of the owner state before the reset still holds, read from the file the reset moved aside (matched against the
// heads the ledger recorded). Without that file its key cannot be checked (review 2, R2-M2): the lock entries from before
// the reset count by their own signature (none can be added there later, and a lock only holds limits down), the owner's
// lock and a self-signed one from before the reset alike, as ceilings only (review 3, R3-M1: they refuse no confirmation
// and the locks are not unknown), and doctor's problem says the file is missing
{
  const KEY2 = path.join(ROOT, 'owner-key-2.json');
  owner.initOwnerKey(PASS, KEY2);
  const reset = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
    const r = O.resetOwnerState({ by: 'cli' });
    console.log('RESULT ' + JSON.stringify({ moved: r.moved }));
  `], { env: { ...process.env, ...BASE_ENV, LEEWAY_OWNER_KEY_FILE: owner.ownerKeyFile }, encoding: 'utf8', timeout: 60000, cwd: path.join(HERE, '..') });
  let moved = null;
  try { moved = JSON.parse((reset.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7)).moved; } catch { moved = null; }
  check('reset: the owner state file is moved aside', Boolean(moved && fs.existsSync(moved)), reset.stdout + reset.stderr.slice(-800));
  const after = () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const O = await import(${JSON.stringify(new URL('../src/ownerstate.js', import.meta.url).href)});
      const ev = O.evaluateOwnerState({ write: true });
      console.log('RESULT ' + JSON.stringify({ key: ev.accepted.owner.key, active: ev.locks.locks.filter((l) => l.active).map((l) => l.id), problems: ev.locks.problems.map((p) => p.lock + ': ' + p.why), perTx: ev.effective.limits.perTxLimitUsd }));
    `], { env: { ...process.env, ...BASE_ENV, LEEWAY_OWNER_KEY_FILE: KEY2 }, encoding: 'utf8', timeout: 60000, cwd: path.join(HERE, '..') });
    try { return JSON.parse((r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7)); } catch { return { err: r.stdout + r.stderr.slice(-800) }; }
  };
  const a = after();
  check('after the reset, anchored with another owner key: the lock from before the reset still holds (the limit stays clamped)', a.active?.length === 1 && a.perTx === 20 && a.problems.every((w) => w.startsWith('pl_aaaaaaaaaaaaaaaa')), a);
  if (moved && fs.existsSync(moved)) fs.renameSync(moved, path.join(ROOT, 'moved-away.jsonl'));
  const b = after();
  check('without the moved-aside file: the lock still holds (the limit stays clamped, a lock from before the reset signed with another key as well), and a problem says the file is missing', b.active?.includes(a.active?.[0]) && b.active?.includes('pl_aaaaaaaaaaaaaaaa') && b.perTx === 0 && b.problems.some((w) => /moved aside is missing or cannot be read/.test(w)), b);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
