// Owner safety review 2 regressions (1.15, docs/LOOSEN_DELAY.md, docs/POLICY_LOCK.md, docs/STOP.md). Each section follows
// a probe of the second hands-on review, on its own scratch state folder:
//   1. a wait proof starts one wait: after a cancel, a copy of the proof that started the cancelled wait counts for
//      nothing, the next owner confirmation starts a wait of its own, and the change applies only after that one;
//   2. identity wait entries without a valid proof for made-up changes (more than the ledger cache kept of them) do not
//      block a later owner identity change: its wait counts and the change applies after the delay;
//   3. a policy lock from before an owner-state reset holds in a fresh process when the moved-aside file is gone or
//      cannot be read (the lock entries count by their own signature, as a ceiling: review 3 made such a lock refuse no
//      confirmation, and the locks are not unknown); the owner can still accept the reset, which, signed with another
//      owner key than the lock's, ends it;
//   4. an @none exit whose calldata names an address other than the wallet is refused.
// Offline. A scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP per section; LEEWAY_* is cleared first. The clock
// of a child is moved forward by a stub where a delay has to pass (the code never takes a time later than its clock).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const TOP = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-owner-safety-review-2-'));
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
      const O = await import(${u('ownerstate.js')});
      const owner = await import(${u('owner.js')});
      const P = await import(${u('policy.js')});
      const crypto = await import('node:crypto');
      const fs = (await import('node:fs')).default;
      const path = await import('node:path');
      const out = {};
      try { ${body} } catch (e) { out.error = String(e?.message ?? e).slice(0, 400); }
      console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...clean, ...BASE, ...env }, encoding: 'utf8', timeout: 300000, cwd: ROOT });
    const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
    try { return JSON.parse(line); } catch { return { raw: (r.stdout + r.stderr).slice(-1500) }; }
  };
  return { ROOT, H, child };
}
const WAITS = `out.waits = O.identityWaits(O.evaluateOwnerState()).map((w) => w.change);`;

/* ---------------- 1. a wait proof starts one wait (probe q1) ---------------- */
console.log('-- 1. wait proof replay after a cancel');
{
  const { ROOT, H, child } = folder('replay', { LEEWAY_LOOSEN_DELAY: '1m' });
  const OK = path.join(ROOT, 'owner-key.json'), AK = path.join(ROOT, 'agent-key.json');
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: OK }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: AK }, `owner.initOwnerKey('agent pass'); out.ok = true;`);
  const B = child({ LEEWAY_OWNER_KEY_FILE: AK }, `const ev = O.evaluateOwnerState({ write: true }); out.held = ev.held.map((h) => h.change);`);
  const C = B.held?.[0];
  check('setup: the agent\'s start with its own key holds an identity change', Boolean(C), B);
  const unlock = `owner.unlockOwnerKey('owner pass', ${JSON.stringify(OK)})`;
  const c1 = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const r = O.decideChange(${JSON.stringify(C)}, { signer: ${unlock}, by: 'cli' }); out.started = r.waiting?.started === true; ${WAITS}`);
  check('a confirmation with the owner passphrase starts a wait', c1.started === true && c1.waits?.length === 1, c1);
  const d = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const r = O.cancelLoosening(${JSON.stringify(C)}, { by: 'telegram:owner' }); out.cancelled = r.waitCancelled === true; ${WAITS}`);
  check('the owner cancels it', d.cancelled === true && d.waits?.length === 0, d);
  const LEDGER = path.join(H, '.leeway-mcp', 'ledger.jsonl');
  const e = child({ LEEWAY_OWNER_KEY_FILE: OK }, `
    const w1 = fs.readFileSync(${JSON.stringify(LEDGER)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)).find((x) => x.kind === 'owner_loosen_queued' && x.identity && x.waitProof);
    out.written = Boolean(P.recordEvent('owner_loosen_queued', { target: w1.target, by: 'cli', identity: true, waitProof: w1.waitProof, expiresAt: new Date(Date.now() + 60e3).toISOString(), reason: w1.reason }));
    ${WAITS}`);
  check('a copy of the cancelled wait\'s proof in a new wait entry starts no wait', e.written === true && e.waits?.length === 0, e);
  const g = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const r = O.decideChange(${JSON.stringify(C)}, { signer: ${unlock}, by: 'cli' }); out.started = r.waiting?.started === true; out.recorded = !r.waiting;`, { off: 65_000 });
  check('a confirmation after the delay starts a wait of its own (nothing is recorded at once)', g.started === true && g.recorded === false, g);
  const h = child({ LEEWAY_OWNER_KEY_FILE: AK }, `const ev = O.evaluateOwnerState(); out.agentKeyInForce = ev.effective.owner.key === ev.configured.owner.key; out.recordedAgent = ev.recorded.accepted.owner.key === ev.configured.owner.key;`, { off: 65_000 });
  check('the owner key stays in force (the agent\'s key is neither recorded nor in force)', h.agentKeyInForce === false && h.recordedAgent === false, h);
  const i = child({ LEEWAY_OWNER_KEY_FILE: OK }, `const r = O.decideChange(${JSON.stringify(C)}, { signer: ${unlock}, by: 'cli' }); out.recorded = !r.waiting;`, { off: 65_000 + 65_000 });
  check('... and that new wait runs its delay: a confirmation after it records the change', i.recorded === true, i);
}

/* ---------------- 2. made-up identity waits do not block a later one (probe q3) ---------------- */
console.log('-- 2. a flood of unproven identity waits');
{
  const { ROOT, child } = folder('flood', { LEEWAY_LOOSEN_DELAY: '1m' });
  const K1 = path.join(ROOT, 'owner-key.json'), K2 = path.join(ROOT, 'owner-key-rotated.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  // recordEvent writes at most 600 entries of a kind per process and hour: four processes, 2200 entries (more targets
  // than the cache kept before)
  let n = 0;
  for (let k = 0; k < 4; k++) n += child({ LEEWAY_OWNER_KEY_FILE: K1 }, `
    let n = 0; for (let i = 0; i < 550; i++) if (P.recordEvent('owner_loosen_queued', { target: crypto.randomBytes(8).toString('hex'), by: 'cli', identity: true, ...(i % 2 && { waitProof: { via: 'owner', sig: crypto.randomBytes(64).toString('base64') } }), expiresAt: new Date(Date.now() + 60e3).toISOString(), reason: 'x' })) n++;
    out.n = n;`).n ?? 0;
  check('setup: 2200 identity wait entries without a valid proof, for made-up changes', n === 2200, n);
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `owner.initOwnerKey('owner pass 2'); out.ok = true;`);
  const held = child({ LEEWAY_OWNER_KEY_FILE: K2 }, `const ev = O.evaluateOwnerState({ write: true }); out.change = ev.held[0]?.change ?? null;`);
  const C = held.change;
  // and entries with a made-up proof for the real change, before the owner's confirmation
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `
    const h = O.readRecords(O.ownerStateFile).records.filter((r) => r.kind === 'held').at(-1);
    for (let i = 0; i < 80; i++) P.recordEvent('owner_loosen_queued', { target: h.nonce, by: 'cli', identity: true, waitProof: { via: 'owner', sig: crypto.randomBytes(64).toString('base64') }, expiresAt: new Date(Date.now() + 60e3).toISOString(), reason: 'x' });
    out.ok = true;`);
  const unlock = `owner.unlockOwnerKey('owner pass', ${JSON.stringify(K1)})`;
  const d = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const r = O.decideChange(${JSON.stringify(C)}, { signer: ${unlock}, by: 'cli' }); out.started = r.waiting?.started === true; ${WAITS}`);
  check('the owner\'s key rotation: the confirmation starts a wait that counts', Boolean(C) && d.started === true && d.waits?.includes(C), d);
  const e = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const r = O.decideChange(${JSON.stringify(C)}, { signer: ${unlock}, by: 'cli' }); out.recorded = !r.waiting;`, { off: 65_000 });
  check('... a confirmation after the delay records it', e.recorded === true, e);
  const f = child({ LEEWAY_OWNER_KEY_FILE: K2 }, `const ev = O.evaluateOwnerState(); out.rotated = ev.effective.owner.key === ev.configured.owner.key;`, { off: 65_000 });
  check('... and the rotated key is in force', f.rotated === true, f);
}

/* ---------------- 3. a lock from before a reset, its file gone or unreadable (probe q2) ---------------- */
console.log('-- 3. pre-reset locks without the moved-aside file');
{
  const { ROOT, H, child } = folder('reset-file');
  const K1 = path.join(ROOT, 'owner-key.json'), K2 = path.join(ROOT, 'owner-key-2.json');
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `owner.initOwnerKey('owner pass'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const l = child({ LEEWAY_OWNER_KEY_FILE: K1 }, `const r = O.addPolicyLock([{ name: 'LEEWAY_PER_TX_LIMIT_USD', value: '2' }], { signer: owner.unlockOwnerKey('owner pass'), until: '30d' }); out.lock = r.lock;`);
  check('setup: the owner locks perTx at $2', Boolean(l.lock), l);
  child({ LEEWAY_OWNER_KEY_FILE: K1 }, `O.resetOwnerState({ by: 'cli' }); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K2 }, `owner.initOwnerKey('owner pass 2'); out.ok = true;`);
  child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, `O.evaluateOwnerState({ write: true }); out.ok = true;`);
  const VIEW = `const ev = O.evaluateOwnerState(); out.active = (ev.locks?.locks ?? []).filter((l) => l.active).length; out.unverified = (ev.locks?.locks ?? []).filter((l) => l.active && l.unverifiedKey).length; out.perTx = ev.effective.limits.perTxLimitUsd; out.unknown = ev.locks?.unknown ?? null; out.problems = (ev.locks?.problems ?? []).map((p) => p.why);`;
  let v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, VIEW);
  check('control: after the reset the lock holds (perTx $2, not the anchored $4)', v.active === 1 && v.perTx === 2 && v.unknown === null, v);
  const dir = path.join(H, '.leeway-mcp');
  const genuine = fs.readdirSync(dir).find((n) => /\.reset-\d+$/.test(n));
  const f = path.join(dir, genuine);
  // unreadable, in a fresh process (a server restart): every read of that file fails as a permission error would
  const deny = `
    for (const k of ['openSync', 'readFileSync', 'statSync']) { const real = fs[k]; fs[k] = function (p, ...a) { if (path.resolve(String(p)) === path.resolve(${JSON.stringify(f)})) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } return real.call(this, p, ...a); }; }`;
  v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, deny + VIEW);
  check('the moved-aside file cannot be read, a fresh process: the lock holds (perTx $2), a ceiling whose key cannot be checked, and doctor names the file', v.active === 1 && v.unverified === 1 && v.perTx === 2 && v.unknown === null && v.problems.some((p) => p.includes('EACCES')), v);
  // gone: moved out of the state folder
  fs.renameSync(f, path.join(ROOT, genuine));
  v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, VIEW);
  check('the moved-aside file is gone: the lock still holds (perTx $2), as a ceiling', v.active === 1 && v.unverified === 1 && v.perTx === 2 && v.unknown === null, v);
  v = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, VIEW, { off: 31 * 86400e3 });
  check('... after the lock ends: perTx $4', v.active === 0 && v.perTx === 4 && v.unknown === null, v);
  fs.renameSync(path.join(ROOT, genuine), f);
  const acc = child({ LEEWAY_OWNER_KEY_FILE: K2, LEEWAY_PER_TX_LIMIT_USD: '4' }, deny + `const r = O.acceptOwnerReset({ by: 'cli', signer: owner.unlockOwnerKey('owner pass 2', ${JSON.stringify(K2)}) }); out.accepted = Boolean(r); ` + VIEW);
  check('the owner can still accept the reset with the file unreadable (review 2, R2-L1); signed with the owner key in force, another key\'s lock then stops counting', acc.accepted === true && !acc.error && acc.active === 0 && acc.perTx === 4, acc);
}

/* ---------------- 4. @none and an address in the calldata (probe q4) ---------------- */
console.log('-- 4. @none exits');
{
  const C = await import(pathToFileURL(path.join(SRC, 'reduceonly-core.js')).href);
  const WALLET = '0x' + '11'.repeat(20), OTHER = '0x' + 'ad'.repeat(20), PERP = '0x' + '77'.repeat(20);
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const CLOSE = '0x2e1a7d4e';
  const w = (a) => a.replace(/^0x/, '').padStart(64, '0');
  const isBase = (chain, t) => t === USDC;
  const exN = C.parseExits(`base:${PERP}#${CLOSE}@none`);
  const facts = (data) => ({ chain: 'base', calls: [{ to: PERP, data, valued: false }], legs: [{ token: USDC, symbol: 'USDC', direction: 'in', usd: 0.01 }], granted: [], incomplete: false, traced: true, namedReceivers: [] });
  const a = C.exitVerdict(facts(CLOSE + w('7') + w(OTHER)), { exits: exN, isBase, from: WALLET });
  check('@none close(pos, another address), credited inside the protocol: refused, it names the address', !a.ok && a.why.includes(OTHER), a);
  const b = C.exitVerdict(facts(CLOSE + w('7') + w(WALLET)), { exits: exN, isBase, from: WALLET });
  check('@none close(pos, the wallet): passes', b.ok === true, b);
  const c = C.exitVerdict(facts(CLOSE + w('7') + w((10n ** 24n).toString(16))), { exits: exN, isBase, from: WALLET });
  check('@none close(pos, an amount): passes (an amount is not an address)', c.ok === true, c);
}

fs.rmSync(TOP, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED, ` : ''}${passed} passed`);
process.exit(failed ? 1 : 0);
