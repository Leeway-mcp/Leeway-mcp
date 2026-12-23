// 1.6.0 review fixes, owner state: (1) a record whose setting is out of its range or of the wrong type is never accepted,
// whatever its kind, and the setters fail closed (the reservation TTL above 86400 s, 1e300, a fraction; a limit that is
// a string, negative or too large), on an install with an owner key and on a strict one (no key, no Telegram); (2) the
// confirmation of a held change binds the record's `knows` (payload v3); a confirmation without `knows` (what 1.5.x writes,
// also on a change 1.6.0 held) is checked with v2 and read as 1.5.x reads it: what the state lacks is inherited and a
// setting 1.5.x does not know is never loosened by it (final review F2); (3) the execution settings of a record are
// checked like the limits (final review H). Offline; every scenario uses its own scratch HOME with the default paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-review160os-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const section = (t) => console.log(`\n— ${t}`);

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' } };
}
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'review-160-ownerstate', version: '1' });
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
  fs.rmSync(f, { force: true });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
// appends one record to the owner state file, as an agent running as the same OS user can (no ledger entry, no copies):
// `mk` is the source of (O, fold, state copy) => record
const append = (env, mk) => script(env, `import fs from 'node:fs'; const O = await import('SRC/ownerstate.js');
  const { records } = O.readRecords(); const fo = O.fold(records); const S = () => JSON.parse(JSON.stringify(fo.accepted));
  const r = (${mk})(O, fo, S); fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n'); console.log(JSON.stringify({ ok: true }));`);
const ownerRecords = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ttl = (s) => s.budget?.reservations?.ttlSeconds;
const daily = (s) => s.budget?.dailyLimitUsd;
const bad = (s) => !s.budget || /refusing to start|does not match the owner state the ledger recorded/.test(s.err);
const heldLine = (s) => (s.err.match(/WARNING: owner change C[0-9A-F]{16} HELD[^\n]*/) ?? [''])[0];
const heldId = (s) => (/owner change (C[0-9A-F]{16}) HELD/.exec(s.err) ?? [])[1];
const why = (s) => `ttl ${ttl(s)} daily ${daily(s)} · ${(s.err.match(/[^\n]*(refusing|does not match|HELD|Error)[^\n]*/) ?? [''])[0].slice(0, 200)}`;
const ignoredWhy = (env) => script(env, `const O = await import('SRC/ownerstate.js'); const f = O.fold(O.readRecords().records); console.log(JSON.stringify(f.ignored.map((x) => x.why)));`);
const PASS = 'owner passphrase 4242';
const T = { LEEWAY_RESERVATION_TTL_SECONDS: '3600' };

/* ---------- P2: an out-of-range TTL in a record, on a keyed and a strict install ---------- */
for (const keyed of [true, false]) {
  const tag = keyed ? 'keyed' : 'strict';
  section(`a "tightened" record with the TTL out of range (${tag} install)`);
  const H = home(`ttl-${tag}`);
  if (keyed) { const i = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init'); check(`[${tag}] setup: owner key created`, i.status === 0, i.stderr.slice(-200)); }
  const s0 = await serve({ ...H.env, ...T });
  check(`[${tag}] setup: the TTL 3600 is anchored`, !bad(s0) && ttl(s0) === 3600, why(s0));
  for (const v of [86401, 100000, 86400.5, 1e300]) {
    const a = append(H.env, `(O, fo, S) => { const s = S(); s.limits.reservationTtlSeconds = ${v}; return { v: 1, at: new Date().toISOString(), kind: 'tightened', from: fo.acceptedHash, to: O.stateHash(s), state: s }; }`);
    const ig = ignoredWhy(H.env);
    check(`[${tag}] TTL ${v}: the record is ignored, with the reason`, a.ok && Array.isArray(ig) && ig.some((w) => /out of range or of the wrong type \(limits\.reservationTtlSeconds\)/.test(w)), JSON.stringify(ig));
    const s = await serve({ ...H.env, LEEWAY_RESERVATION_TTL_SECONDS: '60' });
    check(`[${tag}] TTL ${v}, then a start with 60: the anchored 3600 stays in force, 3600 -> 60 held`, !bad(s) && ttl(s) === 3600 && /LEEWAY_RESERVATION_TTL_SECONDS 3600 -> 60/.test(heldLine(s)), why(s));
    const s2 = await serve({ ...H.env, ...T });
    check(`[${tag}] TTL ${v}, then the owner's own 3600: 3600, nothing held`, !bad(s2) && ttl(s2) === 3600 && !heldLine(s2), why(s2));
  }
}

/* ---------- P2 (c): the other anchored settings, on a keyed and a strict install ---------- */
for (const keyed of [true, false]) {
  const tag = keyed ? 'keyed' : 'strict';
  section(`a "tightened" record with a limit of the wrong type or out of range (${tag} install)`);
  const H = home(`lim-${tag}`);
  if (keyed) ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  await serve({ ...H.env, ...T });
  // each of these compares as "not looser" (a string, a negative number, a mode Leeway does not know) or as stricter
  for (const [field, v] of [['dailyLimitUsd', '"abc"'], ['dailyLimitUsd', '-1'], ['perTxLimitUsd', '"5"'], ['maxTxPerHour', 'true'], ['microDailyUsd', '{}'], ['grantMaxHours', '-24'], ['newRecipient', '"bogus"'], ['counterpartyLimits', '{ "api.example.com": "x" }']]) {
    append(H.env, `(O, fo, S) => { const s = S(); s.limits.${field} = ${v}; return { v: 1, at: new Date().toISOString(), kind: 'tightened', from: fo.acceptedHash, to: O.stateHash(s), state: s }; }`);
    const ig = ignoredWhy(H.env);
    const s = await serve({ ...H.env, ...T });
    check(`[${tag}] ${field} = ${v}: ignored with the reason, the anchored limits stay in force`, !bad(s) && ig.some?.((w) => w.includes(`(limits.${field})`)) && daily(s) === 50 && ttl(s) === 3600 && !heldLine(s), `${why(s)} | ${JSON.stringify(ig).slice(0, 160)}`);
  }
}

/* ---------- fold: every record kind, the ranges, and values Leeway writes ---------- */
section('fold: the range check covers every record kind and accepts every value Leeway writes');
{
  const r = script(home('fold').env, `
    const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js');
    const st = (mode, extra = {}) => ({ v: 1, owner: { mode, key: null }, telegram: null, limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, grantMaxHours: 24, denylist: [], allowlist: [], newRecipient: 'off', counterpartyLimits: {}, requireApproval: true, reservationTtlSeconds: 3600, ...extra }, execution: { enabled: false, chains: [] } });
    const run = (mode, kind, extra) => { const a = st(mode), s = st(mode, extra); const anchor = { v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) };
      const f = O.fold([anchor, { v: 1, at: 'y', kind, from: O.stateHash(a), to: O.stateHash(s), state: s }]); return { moved: f.acceptedHash !== O.stateHash(a), why: f.ignored.map((x) => x.why) }; };
    const out = {};
    out.kinds = ['tightened', 'unprotected'].map((k) => run(k === 'unprotected' ? 'opt-out' : 'strict', k, { reservationTtlSeconds: 86401 }));
    out.anchor = (() => { const a = st('strict', { reservationTtlSeconds: 1e300 }); const f = O.fold([{ v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) }]); return { accepted: f.accepted != null, why: f.ignored.map((x) => x.why) }; })();
    out.bad = Object.fromEntries([['reservationTtlSeconds', 59], ['reservationTtlSeconds', 3600.5], ['reservationTtlSeconds', '7200'], ['reservationTtlSeconds', null], ['grantMaxHours', 721], ['dailyLimitUsd', 1e300], ['dailyLimitUsd', null], ['requireApproval', 'true'], ['allowlist', 'x'], ['denylist', [1]]].map(([k, v]) => [k + '=' + JSON.stringify(v), O.invalidSetting(st('strict', { [k]: v }))]));
    // values a start writes (the fail-closed ones included) are accepted as tightenings
    out.good = [{ reservationTtlSeconds: 86400 }, { grantMaxHours: 0 }, { dailyLimitUsd: 0 }, { newRecipient: 'deny' }, { counterpartyLimits: { 'api.example.com': 0 } }].map((x) => run('strict', 'tightened', x).moved);
    out.cover = [...Object.keys(O.LOWER), ...Object.keys(O.HIGHER)].filter((k) => !(k in P.ANCHORED_RANGES));
    // the execution settings (final review H): a record whose chains are not a list of strings, or whose flag is not a
    // boolean, is ignored with the reason, and folding it does not throw
    out.exec = [{ enabled: false, chains: 'base' }, { enabled: false, chains: {} }, { enabled: false, chains: null }, { enabled: false, chains: [1] }, { enabled: 0, chains: [] }, { enabled: 'no', chains: [] }, []].map((e) => {
      try { const a = st('strict'), s = { ...st('strict'), execution: e }; const f = O.fold([{ v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) }, { v: 1, at: 'y', kind: 'tightened', from: O.stateHash(a), to: O.stateHash(s), state: s }]); return { moved: f.acceptedHash !== O.stateHash(a), why: f.ignored.map((x) => x.why)[0] ?? null }; } catch (err) { return { threw: err.message }; }
    });
    out.execGood = (() => { const a = st('strict'), s = { ...st('strict'), execution: { enabled: false, chains: [] }, limits: { ...st('strict').limits, dailyLimitUsd: 40 } }; return O.fold([{ v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) }, { v: 1, at: 'y', kind: 'tightened', from: O.stateHash(a), to: O.stateHash(s), state: s }]).accepted.limits.dailyLimitUsd; })();
    console.log(JSON.stringify(out));`);
  check('fold: a "tightened" and an "unprotected" with TTL 86401 are both ignored, with the reason', r.kinds?.every((x) => !x.moved && /out of range/.test(x.why[0] ?? '')), JSON.stringify(r.kinds));
  check('fold: an anchor with an out-of-range TTL is not taken, with the reason', r.anchor && !r.anchor.accepted && /an anchor with a setting out of range/.test(r.anchor.why[0] ?? ''), JSON.stringify(r.anchor));
  check('fold: below 60, a fraction, a string, null, hours over 720, a limit over the largest safe number, a string flag, a list that is not one: all invalid', r.bad && Object.values(r.bad).every((x) => typeof x === 'string'), JSON.stringify(r.bad));
  check('fold: TTL 86400, hours 0, daily 0, newRecipient deny, a $0 counterparty budget: accepted as tightenings', Array.isArray(r.good) && r.good.every(Boolean), JSON.stringify(r.good));
  check('every anchored number has a range (ANCHORED_RANGES covers LOWER and HIGHER)', Array.isArray(r.cover) && r.cover.length === 0, JSON.stringify(r.cover));
  check('fold: execution chains a string, an object, null or not strings, a flag that is not a boolean, execution a list: ignored with the reason, nothing throws', Array.isArray(r.exec) && r.exec.length === 7 && r.exec.every((x) => !x.threw && !x.moved && /out of range or of the wrong type \(execution/.test(x.why ?? '')), JSON.stringify(r.exec));
  check('fold: a record with valid execution settings still tightens', r.execGood === 40, String(r.execGood));
}

/* ---------- the setters fail closed ---------- */
section('the setters fail closed: never this process\'s own value in place of an invalid one');
{
  const H = home('setters');
  const r = script({ ...H.env, LEEWAY_RESERVATION_TTL_SECONDS: '60', LEEWAY_DAILY_LIMIT_USD: '50' }, `
    const P = await import('SRC/policy.js'); const O = await import('SRC/ownerstate.js');
    const set = [86401, 100000, 86400.5, 1e300, NaN, '3600', 30, null].map((v) => P.setReservationTtlSeconds(v));
    const ok = P.setReservationTtlSeconds(3600);
    const cur = O.configuredState();
    const eff = JSON.parse(JSON.stringify(cur)); eff.limits.reservationTtlSeconds = 100000; eff.limits.dailyLimitUsd = 'abc'; eff.limits.maxTxPerHour = -3; eff.limits.newRecipient = 'bogus'; eff.limits.counterpartyLimits = { 'api.example.com': 'x' };
    O.applyOwnerState({ effective: eff, configured: cur, held: [], file: 'x', recorded: null });
    console.log(JSON.stringify({ set, ok, ttl: P.reservationTtlMs() / 1000, daily: P.policy.dailyLimitUsd, perHour: P.policy.maxTxPerHour, nr: P.policy.newRecipient, cp: P.policy.counterpartyLimits['api.example.com'] }));`);
  check('setReservationTtlSeconds: 86401, 100000, 86400.5, 1e300, NaN, a string, 30, null all set 86400 (not the env 60)', Array.isArray(r.set) && r.set.every((x) => x === 86400) && r.ok === 3600, JSON.stringify(r));
  check('applyOwnerState: a TTL out of range sets 86400; a limit out of range or of another type sets 0; an unknown recipient mode sets deny', r.ttl === 86400 && r.daily === 0 && r.perHour === 0 && r.nr === 'deny' && r.cp === 0, JSON.stringify(r));
}
section('a budget too large to be a number is a configuration error');
{
  const r = script({ ...home('cp').env, LEEWAY_COUNTERPARTY_LIMITS: `api.example.com=${'9'.repeat(400)}` }, `const C = await import('SRC/config.js'); const P = await import('SRC/policy.js'); console.log(JSON.stringify({ errors: C.configErrors.filter((e) => /COUNTERPARTY/.test(e)).length, has: 'api.example.com' in P.policy.counterpartyLimits }));`);
  check('LEEWAY_COUNTERPARTY_LIMITS with a 400-digit budget: refused (a configuration error), not written as null', r.errors === 1 && r.has === false, JSON.stringify(r));
}

/* ---------- P3: the confirmation binds `knows` (payload v3) ---------- */
section('fold: a confirmation binds the held record\'s `knows`');
{
  const r = script(home('knows').env, `
    import crypto from 'node:crypto';
    const O = await import('SRC/ownerstate.js');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v ?? null));
    const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), privateKey).toString('base64');
    const st = (daily, ttl) => ({ v: 1, owner: { mode: 'key', key }, telegram: null, limits: { dailyLimitUsd: daily, perTxLimitUsd: 25, denylist: [], ...(ttl && { reservationTtlSeconds: ttl }) }, execution: { enabled: false, chains: [] } });
    const a = st(50, 3600);
    let b = st(100, null);
    const anchor = { v: 1, at: 'x', kind: 'anchor', state: a, hash: O.stateHash(a) };
    const head = O.fold([anchor]).head;
    const held = (nonce, knows) => ({ v: 1, at: 'y', kind: 'held', change: O.changeId(O.stateHash(a), O.stateHash(b)), nonce, base: head, from: O.stateHash(a), to: O.stateHash(b), state: b, ...(knows && { knows }) });
    const conf = (h, proof, knows = h.knows) => ({ v: 1, at: 'z', kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, ...(knows && { knows }), via: 'owner', by: 't', proof: { via: 'owner', ...proof } });
    const res = (recs) => { const f = O.fold([anchor, ...recs]); return { daily: f.accepted.limits.dailyLimitUsd, ttl: f.accepted.limits.reservationTtlSeconds ?? 900, hash: f.acceptedHash === O.stateHash(b), head: f.head, how: f.history.at(-1)?.how, ignored: f.ignored.map((x) => x.why) }; };
    const h1 = held('0123456789abcdef'), h2 = held('fedcba9876543210', O.KNOWS);
    const p2 = (h, d = 'confirm') => O.changePayload(h, d, 2), p3 = (h, d = 'confirm') => O.changePayload(h, d, 3);
    // the confirmation exactly as 1.5.3 writes it (decideChange): the v2 payload spelled out here, no \`knows\`, no sig3
    const v153 = (h) => ({ v: 1, at: 'z', kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign({ t: 'leeway-owner-change', v: 2, decision: 'confirm', change: h.change, from: h.from, to: h.to, nonce: h.nonce, base: h.base }) } });
    // the owner state chain head 1.5.3 records for it in the ledger: the next link after the head the change was held at
    const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
    const head153 = (h, c) => sha('leeway-owner-chain/v1:' + h.base + ':' + sha(canonical(c)));
    const c153 = v153(h2);
    const out = {
      v153: { ...res([h2, c153]), headOk: res([h2, c153]).head === head153(h2, c153) },
      v153reject: O.fold([anchor, h2, { v: 1, at: 'z', kind: 'rejected', change: h2.change, nonce: h2.nonce, from: h2.from, to: h2.to, via: 'owner', by: 'cli', proof: { via: 'owner', sig: sign(p2(h2, 'reject')) } }]).rejected.size,
      v153replay: res([h2, c153, c153]),
      v153forged: res([h2, { ...c153, proof: { via: 'owner', sig: sign({ ...p2(h2), nonce: '0000000000000000' }) } }]),
    };
    // a change held by 1.6.0 that also lowers the TTL below the accepted one (a value in the state, not one left out):
    // 1.5.x cannot show it to the owner, so its v2 confirmation applies the rest and keeps the accepted TTL
    b = st(100, 60);
    const h3 = held('00ff00ff00ff00ff', O.KNOWS);
    out.v153lower = res([h3, v153(h3)]);
    out.v3lower = res([h3, conf(h3, { sig: sign(p2(h3)), sig3: sign(p3(h3)) })]);
    // a record without \`knows\` that a 1.5.x process could write after it (its own reading of the state: TTL 60), with the daily limit lowered
    const after = (() => { const f = O.fold([anchor, h3, v153(h3)]); const s = st(40, 60); return O.fold([anchor, h3, v153(h3), { v: 1, at: 'w', kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s }]); })();
    out.after = { daily: after.accepted.limits.dailyLimitUsd, ttl: after.accepted.limits.reservationTtlSeconds ?? 900, ignored: after.ignored.length };
    b = st(100, null);
    console.log(JSON.stringify({ ...out,
      versions: [O.changePayload(h1).v, O.changePayload(h2).v, JSON.stringify(O.changePayload(h2).knows)],
      v2old: res([h1, conf(h1, { sig: sign(p2(h1)) })]),
      v2knows: res([h2, conf(h2, { sig: sign(p2(h2)) })]),
      v3knows: res([h2, conf(h2, { sig: sign(p2(h2)), sig3: sign(p3(h2)) })]),
      v3stripped: res([h2, conf(h2, { sig: sign(p2(h2)), sig3: sign(p3(h2)) }, null)]),
      v2added: res([h1, conf(h1, { sig: sign(p2(h1)) }, O.KNOWS)]),
      v3other: res([h2, conf(h2, { sig: sign(p2(h2)), sig3: sign({ ...p3(h2), knows: [] }) })]),
      rejectV2: O.fold([anchor, h2, { v: 1, at: 'z', kind: 'rejected', change: h2.change, nonce: h2.nonce, from: h2.from, to: h2.to, knows: O.KNOWS, via: 'owner', proof: { via: 'owner', sig: sign(p2(h2, 'reject')) } }]).rejected.size,
      rejectV3: O.fold([anchor, h2, { v: 1, at: 'z', kind: 'rejected', change: h2.change, nonce: h2.nonce, from: h2.from, to: h2.to, knows: O.KNOWS, via: 'owner', proof: { via: 'owner', sig: sign(p2(h2, 'reject')), sig3: sign(p3(h2, 'reject')) } }]).rejected.size,
    }));`);
  check('changePayload: v2 for a held record without `knows`, v3 (binding `knows`) for one with it', r.versions?.[0] === 2 && r.versions[1] === 3 && r.versions[2] === JSON.stringify(['limits.reservationTtlSeconds']), JSON.stringify(r.versions));
  check('a v2 confirmation of a change held without `knows` (1.5.x) still applies it (the TTL is inherited)', r.v2old?.daily === 100 && r.v2old.ttl === 3600 && !r.v2old.ignored.length, JSON.stringify(r.v2old));
  // F2: before, a v2 confirmation of a record with `knows` was ignored, so 1.6.0 did not take the record 1.5.x took and
  // whose head it recorded in the ledger (the owner state no longer matched the ledger: 1.6.0 refused to start)
  check('a 1.5.3 confirmation (exact record, v2) of a change 1.6.0 held: taken, read as 1.5.x reads it (daily 100, the TTL 3600 inherited)', r.v153?.daily === 100 && r.v153.ttl === 3600 && r.v153.hash && !r.v153.ignored.length, JSON.stringify(r.v153));
  check('... and the owner state head is the one 1.5.3 records in the ledger for it', r.v153?.headOk === true, JSON.stringify(r.v153));
  check('... used once: the same confirmation again is ignored', r.v153replay?.daily === 100 && r.v153replay.ignored.length === 1 && r.v153replay.head === r.v153.head, JSON.stringify(r.v153replay));
  check('... a v2 signature over another nonce decides nothing', r.v153forged?.daily === 50 && r.v153forged.ignored.length === 1, JSON.stringify(r.v153forged));
  check('a 1.5.3 rejection (v2, no `knows`) of a change 1.6.0 held counts', r.v153reject === 1, String(r.v153reject));
  check('a v2 confirmation of a change that lowers the TTL (60, in the state): the rest applies, the accepted TTL 3600 stays (1.5.x cannot show it)', r.v153lower?.daily === 100 && r.v153lower.ttl === 3600 && !r.v153lower.ignored.length && /kept: limits\.reservationTtlSeconds/.test(r.v153lower.how ?? ''), JSON.stringify(r.v153lower));
  check('... the same change confirmed with v3 (the owner was shown the TTL): TTL 60', r.v3lower?.daily === 100 && r.v3lower.ttl === 60 && !r.v3lower.ignored.length, JSON.stringify(r.v3lower));
  check('... a later record without `knows` that has TTL 60 (1.5.x\'s own reading) and a lower daily limit: taken as 1.5.x takes it, TTL 3600 stays', r.after?.daily === 40 && r.after.ttl === 3600 && r.after.ignored === 0, JSON.stringify(r.after));
  check('a confirmation that names `knows` with the v2 signature only is ignored: nothing moves (v3 is checked when it names `knows`)', r.v2knows?.daily === 50 && r.v2knows.ttl === 3600 && r.v2knows.ignored.length === 1, JSON.stringify(r.v2knows));
  check('a v3 confirmation of a record with `knows` applies it as signed (the TTL goes back to the default)', r.v3knows?.daily === 100 && r.v3knows.ttl === 900 && !r.v3knows.ignored.length, JSON.stringify(r.v3knows));
  check('a 1.6.0 confirmation with `knows` and sig3 removed: read as a v2 one (TTL 3600 inherited), never the default it signed', r.v3stripped?.daily === 100 && r.v3stripped.ttl === 3600, JSON.stringify(r.v3stripped));
  check('a confirmation that names `knows` the held record has not (added to a 1.5.x one) is ignored', r.v2added?.daily === 50 && r.v2added.ignored.length === 1, JSON.stringify(r.v2added));
  check('a v3 signature over other `knows` is ignored', r.v3other?.daily === 50 && r.v3other.ignored.length === 1, JSON.stringify(r.v3other));
  check('a rejection that names `knows`: v2 alone does not count, v3 does', r.rejectV2 === 0 && r.rejectV3 === 1, JSON.stringify({ v2: r.rejectV2, v3: r.rejectV3 }));
}

section('the CLI signs v3 for a change with `knows`, and v2 alone for one held by 1.5.x');
{
  const H = home('cli');
  const i = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  check('setup: owner key created', i.status === 0, i.stderr.slice(-200));
  await serve({ ...H.env, ...T });
  let s = await serve(H.env);
  const id = heldId(s);
  const c = id ? ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id) : { status: -1, stderr: 'nothing held' };
  const conf = ownerRecords(H).filter((r) => r.kind === 'confirmed').at(-1);
  check('confirming 3600 -> 900 (held by 1.6.0, with `knows`): the record has the v3 signature and the v2 one for 1.5.x', c.status === 0 && typeof conf?.proof?.sig3 === 'string' && typeof conf.proof.sig === 'string' && conf.knows?.includes('limits.reservationTtlSeconds'), `${c.stderr.slice(-200)} | ${JSON.stringify(conf?.proof ?? {}).slice(0, 80)}`);
  s = await serve(H.env);
  check('... the next start: 900, nothing held', !bad(s) && ttl(s) === 900 && !heldLine(s), why(s));
  // a change held the way 1.5.x writes it: no `knows`
  const a = append(H.env, `(O, fo, S) => { const s = S(); s.limits.dailyLimitUsd = 100; s.limits.grantMaxUsd = 100; s.limits.sessionDailyCapUsd = 100; s.limits.intentMaxUsd = 100; s.limits.intentDailyCapUsd = 100; s.limits.microDailyUsd = 100; return { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(fo.acceptedHash, O.stateHash(s)), nonce: '00112233aabbccdd', base: fo.head, from: fo.acceptedHash, to: O.stateHash(s), state: s, items: ['LEEWAY_DAILY_LIMIT_USD 50 -> 100'] }; }`);
  const id2 = ownerRecords(H).at(-1)?.change;
  const c2 = a.ok ? ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id2) : { status: -1, stderr: a.error };
  const conf2 = ownerRecords(H).filter((r) => r.kind === 'confirmed').at(-1);
  check('confirming a change held without `knows`: v2 only, no `knows`', c2.status === 0 && conf2?.nonce === '00112233aabbccdd' && typeof conf2.proof?.sig === 'string' && !('sig3' in conf2.proof) && !('knows' in conf2), `${c2.stderr.slice(-200)}`);
  s = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '100' });
  check('... a start with daily 100: applied, the TTL stays at 900, nothing held', !bad(s) && daily(s) === 100 && ttl(s) === 900 && !heldLine(s), why(s));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} review-160 owner state checks FAILED` : `\nall ${passed} review-160 owner state checks passed`);
process.exit(failed ? 1 : 0);
