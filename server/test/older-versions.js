// 1.6.0 next to 1.5.2 and 1.5.3 on one state folder (hands-on review of 1.6.0, P2-1). 1.6.0 anchors a setting 1.5.x does
// not know (LEEWAY_RESERVATION_TTL_SECONDS, written only when it is not the default). A 1.5.x start records the owner
// state without it; 1.6.0 must then still start (the record the ledger recorded is folded, not ignored), keep the TTL
// the owner raised, and still let the owner go back to the default on purpose (a 1.6.0 record lists the fields it
// leaves out at their default in `knows`, so only a 1.5.x record inherits them). And a change 1.6.0 held that the owner
// confirms with a 1.5.x CLI (v2, no `knows`) must not stop 1.6.0 either, nor lower the TTL (1.6.0 final review F2).
//
// By default the older starts are simulated: a record shaped like the one each older version writes (the 1.6.0 state
// without the fields that version does not know, no `knows`), with its ledger entry and the copies outside the state
// folder, and the confirmation record each older CLI writes. With LEEWAY_TEST_OLDER_152 and LEEWAY_TEST_OLDER_153 naming
// installed packages (folders with src/index.js and their dependencies, e.g. `npm install leeway-mcp@1.5.2` and an `npm
// pack` of release/1.5.3 in a scratch prefix), the real servers and CLIs run instead. Offline; every run uses its own scratch HOME with the default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-older-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const OLDER = { '1.5.2': process.env.LEEWAY_TEST_OLDER_152 || null, '1.5.3': process.env.LEEWAY_TEST_OLDER_153 || null };
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' } };
}
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
const ttyCliAt = (entry, env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, entry, ...args], { env, encoding: 'utf8', input, timeout: 60000 });
// starts an MCP server over stdio (this tree's, or an installed older package's), reads my_budget, stops it
async function serve(env, entry = 'src/index.js') {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'older-versions', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
const ownerRecords = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// what an older version's start with the default settings writes on a folder whose accepted state has fields it does not
// know: a `tightened` record of the state without them (no `knows`), its ledger entry and the copies outside the folder
const DROP = { '1.5.2': ['reservationTtlSeconds', 'microDailyUsd', 'microDailyDefault'], '1.5.3': ['reservationTtlSeconds'] };
const simulatedOlderStart = (env, v) => script(env, `import fs from 'node:fs';
  const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js');
  const { records } = O.readRecords(); const f = O.fold(records);
  const s = JSON.parse(JSON.stringify(f.accepted)); for (const k of ${JSON.stringify(DROP[v])}) delete s.limits[k];
  if (O.stateHash(s) === f.acceptedHash) { console.log(JSON.stringify({ wrote: false })); process.exit(0); }
  const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
  const g = O.fold([...records, r]);
  P.recordEvent('owner_state_changed', { target: g.head, reason: 'tightened (older version)' });
  A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
  console.log(JSON.stringify({ wrote: true, to: r.to }));`);
// what `leeway-mcp owner-key confirm <id>` of an older version writes (1.5.2 and 1.5.3 decideChange): a `confirmed` record
// with the v2 signature only and no `knows`, the ledger entries (the owner state head 1.5.x computes: the next link after
// the head the change was held at) and the copies outside the folder. Spelled out here, not taken from this tree's code.
const simulatedOlderConfirm = (env, id) => script(env, `import fs from 'node:fs'; import crypto from 'node:crypto';
  const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js'); const W = await import('SRC/owner.js');
  const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v ?? null));
  const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
  const { records } = O.readRecords(); const h = records.filter((r) => r.kind === 'held' && r.change === ${JSON.stringify(id)}).at(-1);
  const key = W.unlockKeyFile(${JSON.stringify(PASS)}, W.ownerKeyFile);
  const payload = { t: 'leeway-owner-change', v: 2, decision: 'confirm', change: h.change, from: h.from, to: h.to, nonce: h.nonce, base: h.base };
  const r = { v: 1, at: new Date().toISOString(), kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, via: 'owner', by: 'cli', proof: { via: 'owner', sig: crypto.sign(null, Buffer.from(canonical(payload)), key).toString('base64') } };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
  P.recordEvent('owner_change_confirmed', { target: h.change, by: 'cli', reason: 'confirmed (older version)' });
  P.recordEvent('owner_state_changed', { target: sha('leeway-owner-chain/v1:' + h.base + ':' + sha(canonical(r))), reason: 'confirmed (older version)' });
  A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
  console.log(JSON.stringify({ ok: true }));`);
function olderConfirm(env, v, id) {
  if (OLDER[v]) { const c = ttyCliAt(path.join(OLDER[v], 'src', 'index.js'), env, `${PASS}\n`, 'owner-key', 'confirm', id); return { ok: c.status === 0, err: c.stderr, real: true }; }
  const o = simulatedOlderConfirm(env, id);
  return { ok: !o.error, err: o.error ?? '', real: false };
}
async function older(env, v) {
  if (OLDER[v]) { const s = await serve(env, path.join(OLDER[v], 'src', 'index.js')); return { ok: s.budget != null, err: s.err, real: true }; }
  const o = simulatedOlderStart(env, v);
  return { ok: !o.error, err: o.error ?? '', real: false };
}
const ttl = (s) => s.budget?.reservations?.ttlSeconds;
const bad = (s) => /refusing to start|does not match the owner state the ledger recorded/.test(s.err);
const heldLine = (s) => (s.err.match(/WARNING: owner change C[0-9A-F]{16} HELD[^\n]*/) ?? [''])[0];
const why = (s) => `ttl ${ttl(s)} · ${(s.err.match(/[^\n]*(refusing|does not match|HELD)[^\n]*/) ?? [''])[0].slice(0, 220)}`;
const PASS = 'owner passphrase 4242';
const T = { LEEWAY_RESERVATION_TTL_SECONDS: '3600' };

console.log(`older versions: 1.5.2 ${OLDER['1.5.2'] ? `real (${OLDER['1.5.2']})` : 'simulated'}, 1.5.3 ${OLDER['1.5.3'] ? `real (${OLDER['1.5.3']})` : 'simulated'}`);

/* ---------- ping-pong on one state folder: 1.5.2 -> 1.6.0, 1.5.3 -> 1.6.0 -> 1.5.3 -> 1.6.0 ---------- */
{
  const H = home('pingpong');
  const init = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  check('setup: owner key created', init.status === 0, init.stderr.slice(-200));
  // the first start: a real 1.5.2 anchors the owner state; simulated, 1.6.0 does
  const first = OLDER['1.5.2'] ? await older(H.env, '1.5.2') : { ok: (await serve(H.env)).budget != null };
  check('first start anchors the owner state', first.ok && ownerRecords(H)[0]?.kind === 'anchor', first.err?.slice(-200));
  let s = await serve(H.env);
  check('1.6.0 on it with the default TTL: starts, 900 s, nothing held', !bad(s) && ttl(s) === 900 && !heldLine(s), why(s));
  s = await serve({ ...H.env, ...T });
  check('1.6.0 raises the TTL to 3600 s: a tightening, in force at once', !bad(s) && ttl(s) === 3600 && !heldLine(s) && ownerRecords(H).some((r) => r.kind === 'tightened' && r.state.limits.reservationTtlSeconds === 3600 && r.knows?.includes('limits.reservationTtlSeconds')), why(s));

  let o = await older(H.env, '1.5.2');
  check('1.5.2 starts on the same folder', o.ok, o.err.slice(-300));
  const fromOlder = ownerRecords(H).at(-1);
  check('... and records the owner state without the TTL (and without `knows`)', fromOlder.kind === 'tightened' && !('reservationTtlSeconds' in fromOlder.state.limits) && !('knows' in fromOlder), JSON.stringify(fromOlder).slice(0, 200));
  s = await serve(H.env);
  check('1.6.0 with the default after 1.5.2: it starts (P2-1), the anchored 3600 s stays in force, going back to 900 is held', !bad(s) && ttl(s) === 3600 && /LEEWAY_RESERVATION_TTL_SECONDS 3600 -> 900/.test(heldLine(s)), why(s));
  s = await serve({ ...H.env, ...T });
  check('1.6.0 with 3600 again: starts, 3600 s, nothing held', !bad(s) && ttl(s) === 3600 && !heldLine(s), why(s));

  o = await older(H.env, '1.5.3');
  check('1.5.3 starts on the same folder', o.ok, o.err.slice(-300));
  s = await serve({ ...H.env, ...T });
  check('1.6.0 with 3600 after 1.5.3: starts, 3600 s, nothing held', !bad(s) && ttl(s) === 3600 && !heldLine(s), why(s));
  o = await older(H.env, '1.5.3');
  check('1.5.3 starts again', o.ok, o.err.slice(-300));
  s = await serve(H.env);
  check('1.6.0 with the default after 1.5.3: starts, 3600 s stays, going back to 900 is held', !bad(s) && ttl(s) === 3600 && /LEEWAY_RESERVATION_TTL_SECONDS 3600 -> 900/.test(heldLine(s)), why(s));

  // doctor agrees: the owner state matches the ledger
  const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: H.env, encoding: 'utf8', timeout: 60000 });
  check('doctor reads the owner state (no "does not match")', !/does not match the owner state the ledger recorded/.test(doc.stdout + doc.stderr) && /owner state/.test(doc.stdout), (doc.stdout.match(/[^\n]*owner state[^\n]*/) ?? [''])[0].slice(0, 200));

  // the owner goes back to the default on purpose: confirmed with the owner key, it holds after more older starts
  const id = (/owner change (C[0-9A-F]{16}) HELD/.exec(s.err) ?? [])[1];
  const c = id ? ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id) : { status: -1, stderr: 'no held change' };
  check('the owner confirms going back to the default with the owner key', c.status === 0, c.stderr.slice(-200));
  const conf = ownerRecords(H).filter((r) => r.kind === 'confirmed').at(-1);
  check('... the confirmation record carries the held record\'s `knows`', conf?.knows?.includes('limits.reservationTtlSeconds') && !('reservationTtlSeconds' in (conf?.state?.limits ?? {})), JSON.stringify(conf ?? {}).slice(0, 200));
  s = await serve(H.env);
  check('1.6.0 with the default after the confirmation: 900 s, nothing held', !bad(s) && ttl(s) === 900 && !heldLine(s), why(s));
  o = await older(H.env, '1.5.3');
  s = await serve(H.env);
  check('... a 1.5.3 start after it changes nothing: 900 s, nothing held (the confirmed default is not inherited back)', o.ok && !bad(s) && ttl(s) === 900 && !heldLine(s), why(s));
  s = await serve({ ...H.env, LEEWAY_RESERVATION_TTL_SECONDS: '60' });
  check('... and lowering it below the default is still held', !bad(s) && ttl(s) === 900 && /LEEWAY_RESERVATION_TTL_SECONDS 900 -> 60/.test(heldLine(s)), why(s));
}

/* ---------- fold: only a record without `knows` inherits; `knows` names only the fields that may be left out ---------- */
{
  const r = script(home('fold').env, `
    const O = await import('SRC/ownerstate.js');
    const st = (ttl, extra = {}) => ({ v: 1, owner: { mode: 'strict', key: null }, telegram: null, limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, denylist: [], ...(ttl && { reservationTtlSeconds: ttl }), ...extra }, execution: { enabled: false, chains: [] } });
    const a = st(3600), lo = st(null), lo2 = st(null, { perTxLimitUsd: 20 });
    const anchor = { v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) };
    const t = (s, extra = {}) => ({ v: 1, at: 'y', kind: 'tightened', from: O.stateHash(a), to: O.stateHash(s), state: s, ...extra });
    const older = O.fold([anchor, t(lo2)]);
    const known = O.fold([anchor, t(lo2, { knows: O.KNOWS })]);
    const forged = O.fold([anchor, t(lo2, { knows: ['limits.perTxLimitUsd', 'limits.reservationTtlSeconds'] })]);
    const other = O.fold([anchor, t(st(null, { perTxLimitUsd: 20, dailyLimitUsd: 40 }) , { knows: ['limits.perTxLimitUsd'] })]);
    console.log(JSON.stringify({
      older: { ttl: older.accepted.limits.reservationTtlSeconds, perTx: older.accepted.limits.perTxLimitUsd, ignored: older.ignored.length, hash: older.acceptedHash === O.stateHash(lo2) },
      known: { ignored: known.ignored.length, moved: known.acceptedHash !== O.stateHash(a) },
      forged: { ignored: forged.ignored.length },
      other: { ttl: other.accepted.limits.reservationTtlSeconds, ignored: other.ignored.length },
    }));`);
  check('fold: a record without `knows` (1.5.x) inherits the TTL, applies what it changes and keeps its own hash', r.older?.ttl === 3600 && r.older.perTx === 20 && r.older.ignored === 0 && r.older.hash, JSON.stringify(r));
  check('fold: the same record from 1.6.0 (`knows` the TTL) drops the TTL to the default: a loosening, ignored as a "tightened"', r.known?.ignored === 1 && r.known.moved === false, JSON.stringify(r.known));
  check('fold: `knows` with any other field changes nothing (it only names fields left out at their default)', r.forged?.ignored === 1 && r.other?.ttl === 3600 && r.other.ignored === 0, JSON.stringify({ forged: r.forged, other: r.other }));
}

/* ---------- a change 1.6.0 held, confirmed with an older version's CLI (1.6.0 final review F2) ---------- */
// 1.5.x signs v2 and writes no `knows`; it takes the confirmation and records the owner state head in the ledger. 1.6.0
// must take it too (before, it ignored it and refused to start: the owner state no longer matched the ledger), read it as
// 1.5.x reads it, and never let it loosen a setting 1.5.x does not know (the reservation TTL)
const daily = (s) => s.budget?.dailyLimitUsd;
const D = { LEEWAY_DAILY_LIMIT_USD: '100' };
for (const v of ['1.5.2', '1.5.3']) {
  for (const [tag, anchorEnv, heldEnv, expectTtl, stillHeld] of [
    ['daily raise', {}, D, 900, null],
    ['daily raise, TTL 3600 anchored, back to the default', T, D, 3600, /LEEWAY_RESERVATION_TTL_SECONDS 3600 -> 900/],
    ['daily raise and the TTL lowered to 60', {}, { ...D, LEEWAY_RESERVATION_TTL_SECONDS: '60' }, 900, /LEEWAY_RESERVATION_TTL_SECONDS 900 -> 60/],
  ]) {
    const name = `${v} confirms: ${tag}`;
    const H = home(`confirm-${v}-${tag.replace(/[^a-z0-9]+/gi, '-')}`);
    const init = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
    await serve({ ...H.env, ...anchorEnv });
    let s = await serve({ ...H.env, ...heldEnv });
    const id = (/owner change (C[0-9A-F]{16}) HELD/.exec(s.err) ?? [])[1];
    const h = ownerRecords(H).filter((r) => r.kind === 'held').at(-1);
    check(`[${name}] setup: 1.6.0 holds it, its held record lists \`knows\``, init.status === 0 && Boolean(id) && Array.isArray(h?.knows), why(s));
    const c = id ? olderConfirm(H.env, v, id) : { ok: false, err: 'nothing held' };
    const conf = ownerRecords(H).filter((r) => r.kind === 'confirmed').at(-1);
    check(`[${name}] ${c.real ? 'the real' : 'a simulated'} ${v} CLI confirms it: v2 only, no \`knows\``, c.ok && conf?.nonce === h?.nonce && typeof conf.proof?.sig === 'string' && !('sig3' in conf.proof) && !('knows' in conf), c.err.slice(-300));
    s = await serve({ ...H.env, ...heldEnv });
    check(`[${name}] 1.6.0 starts after it with the same settings (the owner state matches the ledger)`, !bad(s) && s.budget != null, why(s));
    check(`[${name}] ... the daily raise is in force, the TTL is ${expectTtl} s${stillHeld ? ', and the TTL change is held again for a 1.6.0 confirmation' : ', nothing held'}`, daily(s) === 100 && ttl(s) === expectTtl && (stillHeld ? stillHeld.test(heldLine(s)) : !heldLine(s)), `daily ${daily(s)} · ${why(s)}`);
    const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...H.env, ...heldEnv }, encoding: 'utf8', timeout: 60000 });
    check(`[${name}] doctor reads the owner state (no "does not match")`, !/does not match the owner state the ledger recorded|cannot be verified/.test(doc.stdout + doc.stderr), (doc.stdout.match(/[^\n]*owner state[^\n]*/) ?? [''])[0].slice(0, 200));
    if (stillHeld) {
      const id2 = (/owner change (C[0-9A-F]{16}) HELD/.exec(s.err) ?? [])[1];
      const c2 = id2 ? ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id2) : { status: -1, stderr: 'nothing held' };
      s = await serve({ ...H.env, ...heldEnv });
      const want = Number(heldEnv.LEEWAY_RESERVATION_TTL_SECONDS ?? 900);
      check(`[${name}] ... the owner confirms the TTL change with 1.6.0 (shown, v3): ${want} s, nothing held`, c2.status === 0 && !bad(s) && ttl(s) === want && daily(s) === 100 && !heldLine(s), `${c2.stderr.slice(-200)} | ${why(s)}`);
    }
  }
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} older-version checks FAILED` : `\nall ${passed} older-version checks passed`);
process.exit(failed ? 1 : 0);
