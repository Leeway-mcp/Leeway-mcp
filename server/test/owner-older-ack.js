// The owner's acknowledgement of an older-version record (1.11, `leeway-mcp owner-state acknowledge-older`). After an
// older Leeway (1.10 or earlier) started on the state folder while LEEWAY_ALLOWLIST_PARTIES was on, every start of this
// version warns and doctor shows a `!` allowlist parties row (red team round 2, N4). An owner who reviewed what that
// version decided and has no change to confirm acknowledges that one record with the owner key in force: an
// owner_state_older_acknowledged ledger entry naming the owner state head of the record's history entry. Checked here:
//   - happy path: the warning and the `!` row, no terminal and a wrong typed confirmation refused, the signed entry, then
//     quiet starts and a ✓ row for that record only; a second run writes nothing; the owner state head does not move;
//   - a newer older-version record warns again, and the old acknowledgement (in place, or copied after it, or with its
//     head rewritten) does not silence it; the owner acknowledges the new one;
//   - a wrong key (another key file, another signer, entries signed with another key) acknowledges nothing;
//   - forged entries the agent writes into the state folder (unsigned, a random signature, an owner state file line) are
//     ignored and named; one moved from the place it was signed for does not count;
//   - with the owner key on probation the command and the function refuse, and a signed entry counts for nothing;
//   - with LEEWAY_OWNER_PUBKEY pinning another key the command refuses and a signed entry does not count; with the pin on
//     the owner's key it does;
//   - no MCP tool reaches it; this version's `ledger verify` takes the entry, and with LEEWAY_TEST_OLDER_110 (a folder
//     with a 1.10 server's src/ and node_modules) the older version starts and verifies the ledger with it too.
// The older start is simulated by default: the record 1.10 writes (the state without the switch, its `knows`). With
// LEEWAY_TEST_OLDER_110 the older version's own start runs instead. Offline; every install has its own scratch HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; throwaway owner keys only.
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const SRCURL = (f) => pathToFileURL(path.join(SRC, f)).href;
const MODE = process.argv[2] || 'main';
const OLDER = process.env.LEEWAY_TEST_OLDER_110 || null;
const PASS = 'correct horse battery staple';
const out = (o) => console.log('@@' + JSON.stringify(o));
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const OLDER_RE = /an older Leeway version \(1\.10 or earlier\) started on this state folder/;

/* ---------------- children (each runs in the scratch environment it is given) ---------------- */
if (MODE === 'key') {
  const W = await import(SRCURL('owner.js'));
  const k = W.initOwnerKey(PASS, process.env.KEY_OUT || undefined);
  out({ publicKey: k.publicKey, file: k.file });
  process.exit(0);
}
if (MODE === 'start') {
  // one start of this version, as the server does it (index.js: evaluate with write, apply with the probation bound)
  const O = await import(SRCURL('ownerstate.js'));
  const T = await import(SRCURL('ownertrust.js'));
  const ev = O.evaluateOwnerState({ write: true });
  const t = T.applyOwnerStateWithTrust(ev);
  const w = ev.warnings.find((x) => OLDER_RE.test(x)) ?? null;
  out({ olderWarned: Boolean(w), warning: w, older: ev.olderRecord ? { head: ev.olderRecord.head, at: ev.olderRecord.at, counts: ev.olderRecord.status.counts } : null, head: ev.head, probation: Boolean(t?.probation), ap: O.flagOn(ev.accepted?.limits, 'allowlistParties') });
  process.exit(0);
}
if (MODE === 'older') {
  if (process.env.OLDER_SRC) {
    // the older version's own start on this state folder
    const O = await import(pathToFileURL(path.join(process.env.OLDER_SRC, 'ownerstate.js')).href);
    const ev = O.evaluateOwnerState({ write: true }); O.applyOwnerState(ev);
    out({ ok: true, real: true });
    process.exit(0);
  }
  // the record 1.10 writes at its start: the state it is configured with, which has no allowlistParties field, and its
  // `knows` (1.6.0 to 1.10 name only the reservation TTL)
  const O = await import(SRCURL('ownerstate.js'));
  const ev = O.evaluateOwnerState();
  const recs = ev.records.filter((r) => !r.computedHere);
  const f = O.fold(recs);
  const s = JSON.parse(JSON.stringify(f.accepted));
  delete s.limits.allowlistParties;
  const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: [...O.LEGACY_KNOWS] };
  fs.appendFileSync(ev.file, JSON.stringify(r) + '\n');
  const f2 = O.fold([...recs, r]);
  out({ ok: f2.acceptedHash === r.to, how: f2.history.at(-1)?.how ?? null, head: f2.head });
  process.exit(0);
}
if (MODE === 'fn') {
  // function-level calls: acknowledgeOlderRecord with a given signer, and entries written as anything running as this OS
  // user can (recordOlderAcknowledgement takes any proof that is shaped as one: the readers check the signature)
  const O = await import(SRCURL('ownerstate.js'));
  const P = await import(SRCURL('policy.js'));
  const W = await import(SRCURL('owner.js'));
  const res = {};
  const signer = process.env.SIGNER_PRIV ? crypto.createPrivateKey(process.env.SIGNER_PRIV) : process.env.SIGNER_FILE ? W.unlockKeyFile(PASS, process.env.SIGNER_FILE) : null;
  if (process.env.CALL === 'ack') { try { res.r = O.acknowledgeOlderRecord({ signer }); } catch (e) { res.error = e.message; } }
  if (process.env.CALL === 'write') {
    // a correctly signed entry for the current older record, written directly (no probation or pin check)
    const ev = O.evaluateOwnerState();
    const recs = ev.records.filter((r) => !r.computedHere);
    const rec = O.olderUnenforcedRecord(O.fold(recs));
    const key = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
    const at = new Date().toISOString(), ledgerTip = P.ledgerTipNow(), reason = O.olderAckReason(rec);
    const payload = O.olderAckPayload(rec, key, at, { ledgerTip, by: 'cli', reason });
    try { res.seq = P.recordOlderAcknowledgement({ record: { head: rec.head, at: rec.at }, key, proof: W.proofFor(signer, payload), at, by: 'cli', reason, ledgerTip }).seq; } catch (e) { res.error = e.message; }
  }
  if (process.env.CALL === 'tip') { const ev = O.evaluateOwnerState(); res.rec = O.olderUnenforcedRecord(O.fold(ev.records.filter((r) => !r.computedHere))); res.tip = P.ledgerTipNow(); }
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-older-ack-'));
const FAKE_TTY = pathToFileURL(path.resolve(path.dirname(SELF), 'fixtures', 'fake-tty.mjs')).href;
const ENTRY = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
const LIST = '0x' + 'aa'.repeat(20);
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const env = {
    ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_EXECUTION: 'off',
    LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on', ...extra,
  };
  return { h, d: path.join(h, '.leeway-mcp'), L: path.join(h, '.leeway-mcp', 'ledger.jsonl'), OS: path.join(h, '.leeway-mcp', 'ledger.owner.jsonl'), env };
}
function child(mode, env, extra = {}) {
  const r = spawnSync(process.execPath, [SELF, mode], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) return { childError: `exit ${r.status}: ${(r.stdout || '').slice(-600)} ${(r.stderr || '').slice(-900)}` };
  return JSON.parse(line.slice(2));
}
const older = (H) => child('older', H.env, OLDER ? { OLDER_SRC: path.join(OLDER, 'src') } : {});
const cli = (env, ...args) => spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf8', timeout: 120000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, ENTRY, ...args], { env, encoding: 'utf8', input, timeout: 120000 });
const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const acks = (H) => readLines(H.L).filter((e) => e.kind === 'owner_state_older_acknowledged');
// appends one ledger entry the way anything running as the OS user can: chained to the last line, hashed, no lock
function appendRaw(file, body) {
  const last = readLines(file).at(-1);
  const e = { seq: (last?.seq ?? 0) + 1, ...body, prev: last?.hash ?? '0'.repeat(64) };
  e.hash = crypto.createHash('sha256').update(canonical(e)).digest('hex');
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  return e;
}
const tipOf = (file) => { const l = readLines(file).at(-1); return { seq: l.seq, hash: l.hash }; };
const payload = (rec, key, at, tip, reason) => ({ t: 'leeway-older-ack', v: 1, record: { head: rec.head, at: rec.at }, key, at, ledgerTip: tip, by: 'cli', reason });
const reasonOf = (rec) => `the older-version record at owner state head ${rec.head.slice(0, 16)} acknowledged by the owner`;
const ackBody = (rec, key, at, sig, tip = null, reason = reasonOf(rec)) => ({ at, day: at.slice(0, 10), kind: 'owner_state_older_acknowledged', by: 'cli', record: { head: rec.head, at: rec.at }, key, ...(tip && { ledgerTip: tip }), reason, ...(sig !== undefined && { proof: { via: 'owner', sig } }) });
const signWith = (priv, p) => crypto.sign(null, Buffer.from(canonical(p)), priv).toString('base64');
const apRows = (o) => String(o).split('\n').filter((l) => /^\s*[✓!✗]\s+allowlist parties/.test(l));
const warnRow = (o) => apRows(o).find((l) => /^\s*!\s+allowlist parties\s+an older Leeway version \(1\.10 or earlier\) started on this state folder/.test(l)) ?? null;
const okRow = (o) => apRows(o).find((l) => /^\s*✓\s+allowlist parties\s+an older Leeway version \(1\.10 or earlier\) started on this state folder at .* acknowledged by the owner on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(ledger entry \d+, owner key [0-9A-F:]+\)/.test(l)) ?? null;
const doctor = (env) => cli(env, 'doctor').stdout;
// the fix line under a `!` row (doctor prints it on the next line)
const fixOf = (o) => { const ls = String(o).split('\n'); const i = ls.findIndex((l) => /^\s*!\s+allowlist parties\s+an older Leeway/.test(l)); return i >= 0 ? ls.slice(i + 1, i + 3).join(' ') : ''; };
const other = crypto.generateKeyPairSync('ed25519');
const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const otherPem = other.privateKey.export({ format: 'pem', type: 'pkcs8' });
const ACK_INPUT = `acknowledge older\n${PASS}\n`;
if (OLDER) console.log(`- older starts: the older version's own (${OLDER})`); else console.log('- older starts: simulated (set LEEWAY_TEST_OLDER_110 to a 1.10 server folder for its own)');

// 1. happy path, then a newer older-version record and replays of the old acknowledgement
{
  const H = scratch('happy');
  const k = child('key', H.env);
  const s1 = child('start', H.env);
  check('setup: the first start anchors the owner key (not on probation) with the switch on, and does not warn', typeof k.publicKey === 'string' && s1.ap === true && s1.probation === false && !s1.olderWarned, { k, s1 });
  const o1 = older(H);
  const s2 = child('start', H.env);
  check('an older start while the switch is on: the next start warns, and names that record', o1.ok === true && s2.olderWarned && typeof s2.older?.head === 'string' && s2.older.counts === false && /owner-state acknowledge-older/.test(s2.warning), { o1, s2 });
  const recA = s2.older;
  let d = doctor(H.env);
  check('doctor: the `!` allowlist parties row, its fix naming `owner-state acknowledge-older`', Boolean(warnRow(d)) && !okRow(d) && /run `leeway-mcp owner-state acknowledge-older` in your own terminal/.test(fixOf(d)), apRows(d).join(' | ') + ' || ' + fixOf(d));
  const before = readLines(H.L).length;
  const nt = cli(H.env, 'owner-state', 'acknowledge-older');
  check('no terminal: `owner-state acknowledge-older` is refused, nothing written', nt.status === 1 && /owner-state acknowledge-older is read from a terminal only \(stdin is not a TTY\)/.test(nt.stderr) && readLines(H.L).length === before, nt.stderr.trim().slice(-300));
  const no = ttyCli(H.env, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-older');
  check('terminal: a wrong typed confirmation acknowledges nothing', no.status === 1 && /not acknowledged: nothing was changed/.test(no.stderr) && /OLDER VERSION: an older Leeway \(1\.10 or earlier\) recorded the owner state at/.test(no.stderr) && acks(H).length === 0, no.stderr.trim().slice(-400));
  const yes = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const a1 = acks(H).at(-1);
  check('terminal: the owner acknowledges it (typed confirmation, owner passphrase)', yes.status === 0 && /Acknowledged: ledger entry \d+ \(owner_state_older_acknowledged, signed with owner key [0-9A-F:]+\)/.test(yes.stdout), `${yes.stdout.trim()} | ${yes.stderr.trim().slice(-400)}`);
  check('the ledger records the signed entry naming that record\'s head, right after the entry it was signed to follow', a1 && a1.record?.head === recA.head && a1.record?.at === recA.at && a1.key === k.publicKey && a1.proof?.via === 'owner' && a1.ledgerTip?.seq === a1.seq - 1 && a1.ledgerTip?.hash === a1.prev, a1);
  const s3 = child('start', H.env);
  check('after it: the next start does not warn, and the owner state head did not move', !s3.olderWarned && s3.older?.head === recA.head && s3.older.counts === true && s3.ap === true, s3);
  const s3b = child('start', H.env);
  check('... nor the start after it', !s3b.olderWarned && s3b.older?.counts === true, s3b);
  d = doctor(H.env);
  check('doctor: a ✓ allowlist parties row for that record (acknowledged by the owner, the entry and the key)', Boolean(okRow(d)) && !warnRow(d), apRows(d).join(' | '));
  const n0 = readLines(H.L).length;
  const again = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('a second run says it is acknowledged already and writes nothing', again.status === 0 && /Already acknowledged: ledger entry \d+/.test(again.stdout) && readLines(H.L).length === n0, again.stdout.trim() + again.stderr.trim().slice(-300));
  const v = cli(H.env, 'ledger', 'verify');
  check('this version\'s `ledger verify` takes the entry', v.status === 0, (v.stdout + v.stderr).slice(-300));

  // a newer older-version record (another start of an older version): it warns again, the old acknowledgement does not count
  const o2 = older(H);
  const s4 = child('start', H.env);
  check('replay: a later older start writes a new record, and the next start warns again (another head)', o2.ok === true && s4.olderWarned && s4.older?.head !== recA.head && s4.older.counts === false && /acknowledges? an earlier older-version record, not this one/.test(s4.warning), { o2, s4 });
  const recB = s4.older;
  d = doctor(H.env);
  check('replay: doctor shows `!` again for the new record (no ✓), naming the old entry as one of an earlier record', Boolean(warnRow(d)) && !okRow(d) && new RegExp(`ledger entry ${a1.seq} acknowledges an earlier older-version record`).test(warnRow(d)), apRows(d).join(' | '));
  // the old acknowledgement copied after the new record, as anything running as the OS user can (re-chained at the end)
  const { seq: _s, prev: _p, hash: _h, ...copy } = a1;
  const c1 = appendRaw(H.L, copy);
  // ... and with its head rewritten to the new record's (the signature covers the head)
  const c2 = appendRaw(H.L, { ...copy, record: { head: recB.head, at: recB.at } });
  const s5 = child('start', H.env);
  check('replay: the old acknowledgement copied after the new record, as is or with the head rewritten, does not silence it', s5.olderWarned && s5.older?.head === recB.head && new RegExp(`ledger entry ${c2.seq} claims to acknowledge this record but is not signed`).test(s5.warning) && new RegExp(`entr(y|ies) [0-9, ]*${c1.seq}`).test(s5.warning), s5);
  const yes2 = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s6 = child('start', H.env);
  d = doctor(H.env);
  check('replay: the owner acknowledges the new record; quiet again, ✓ row', yes2.status === 0 && acks(H).at(-1).record.head === recB.head && !s6.olderWarned && Boolean(okRow(d)), `${yes2.stderr.slice(-300)} | ${JSON.stringify(s6)} | ${apRows(d).join(' | ')}`);
  if (OLDER) {
    // the older version on a ledger and owner state holding these entries: it starts, and its own `ledger verify` passes
    const o3 = older(H);
    const ov = spawnSync(process.execPath, [path.join(OLDER, 'src', 'index.js'), 'ledger', 'verify'], { env: H.env, encoding: 'utf8', timeout: 120000, input: '' });
    const s7 = child('start', H.env);
    check('older reader: the older version starts and its `ledger verify` passes with the acknowledgement entries', o3.ok === true && ov.status === 0 && s7.olderWarned && s7.older?.head !== recB.head, { o3, ov: (ov.stdout + ov.stderr).slice(-300), s7 });
  } else console.log('- older reader of the acknowledgement entry: skipped (set LEEWAY_TEST_OLDER_110)');
}

// 2. a wrong key, and forged entries the agent writes into the state folder
{
  const H = scratch('wrong');
  const k = child('key', H.env);
  child('start', H.env); older(H);
  const s1 = child('start', H.env);
  const rec = s1.older;
  // another owner key file with the same passphrase (`--key-file`)
  const H2 = scratch('wrong-other');
  const k2 = child('key', H2.env);
  const wk = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older', '--key-file', k2.file);
  check('wrong key: another key file is refused after the passphrase, nothing written', wk.status === 1 && /is not the owner key in force .*nothing was changed/.test(wk.stderr) && acks(H).length === 0, wk.stderr.trim().slice(-300));
  const fn = child('fn', H.env, { CALL: 'ack', SIGNER_PRIV: otherPem });
  check('wrong key: acknowledgeOlderRecord with another signer refuses', /is not the owner key in force/.test(String(fn.error)) && acks(H).length === 0, fn);
  const fn0 = child('fn', H.env, { CALL: 'ack' });
  check('no signer: acknowledgeOlderRecord refuses (it needs the owner key)', /needs the owner key/.test(String(fn0.error)) && acks(H).length === 0, fn0);
  // forged ledger entries: unsigned, a random signature, signed with another key (as that key, and claiming the owner's)
  const at = new Date().toISOString();
  const f1 = appendRaw(H.L, ackBody(rec, k.publicKey, at));
  const f2 = appendRaw(H.L, ackBody(rec, k.publicKey, at, crypto.randomBytes(64).toString('base64')));
  let tip = tipOf(H.L);
  const f3 = appendRaw(H.L, ackBody(rec, otherB64, at, signWith(other.privateKey, payload(rec, otherB64, at, tip, reasonOf(rec))), tip));
  tip = tipOf(H.L);
  const f4 = appendRaw(H.L, ackBody(rec, k.publicKey, at, signWith(other.privateKey, payload(rec, k.publicKey, at, tip, reasonOf(rec))), tip));
  // a line in the owner state file shaped as an acknowledgement (no such record kind exists there)
  fs.appendFileSync(H.OS, JSON.stringify({ v: 1, at, kind: 'older_acknowledged', head: rec.head, key: k.publicKey, proof: { via: 'owner', sig: 'x' } }) + '\n');
  const s2 = child('start', H.env);
  const bad = [f1, f2, f3, f4].map((e) => e.seq);
  check('forged: unsigned, badly signed and other-key entries, and an owner state file line, are ignored: the start still warns and names them', s2.olderWarned && s2.older?.head === rec.head && s2.older.counts === false && new RegExp(`ledger entries ${bad.join(', ')} claim to acknowledge this record but are not signed with the owner key in force`).test(s2.warning), s2);
  const d = doctor(H.env);
  check('forged: doctor keeps the `!` row and names the entries', Boolean(warnRow(d)) && !okRow(d) && new RegExp(`ledger entries ${bad.join(', ')} claim`).test(warnRow(d)), apRows(d).join(' | '));
  // an entry signed with the owner key but not at the place it was signed for (signed to follow an earlier entry)
  const W = await import(SRCURL('owner.js'));
  const priv = W.unlockKeyFile(PASS, k.file);
  const early = readLines(H.L).at(-3);
  const mt = { seq: early.seq, hash: early.hash };
  const m = appendRaw(H.L, ackBody(rec, k.publicKey, at, signWith(priv, payload(rec, k.publicKey, at, mt, reasonOf(rec))), mt));
  const s3 = child('start', H.env);
  check('moved: an owner-signed entry not right after the entry it was signed to follow does not count', s3.olderWarned && new RegExp(`ledger entry ${m.seq} acknowledges it but is no longer where it was signed`).test(s3.warning), s3);
  // the owner can still acknowledge it with the right key; the forged entries change nothing about that
  const ok = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s4 = child('start', H.env);
  check('the right key still acknowledges it after the forged entries', ok.status === 0 && !s4.olderWarned && s4.older?.counts === true, `${ok.stderr.slice(-300)} | ${JSON.stringify(s4)}`);
}

// 3. probation: a first start with no key and no Telegram, then a key (adopted, unconfirmed)
{
  const H = scratch('probation');
  const s0 = child('start', H.env);
  child('key', H.env);
  const s1 = child('start', H.env);
  older(H);
  const s2 = child('start', H.env);
  check('probation: the adopted key is on probation, the switch stays on, and the older start warns', s1.probation === true && s2.probation === true && s2.ap === true && s2.olderWarned && /on probation, so it cannot acknowledge it/.test(s2.warning), { s0, s1, s2 });
  const c = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('probation: `owner-state acknowledge-older` is refused before the passphrase, nothing written', c.status === 1 && /acknowledge-older refused: the owner key is unconfirmed/.test(c.stderr) && !/Owner passphrase/.test(c.stderr) && acks(H).length === 0, c.stderr.trim().slice(-300));
  const keyFile = path.join(H.d, 'owner-key.json');
  const fn = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: keyFile });
  check('probation: acknowledgeOlderRecord refuses too', /acknowledge-older refused: the owner key is unconfirmed/.test(String(fn.error)) && acks(H).length === 0, fn);
  const w = child('fn', H.env, { CALL: 'write', SIGNER_FILE: keyFile });
  const s3 = child('start', H.env);
  const d = doctor(H.env);
  check('probation: an entry signed with the key in force, written directly, counts for nothing (start warns, `!` row, its fix says why)', Number.isSafeInteger(w.seq) && s3.olderWarned && s3.older?.counts === false && Boolean(warnRow(d)) && !okRow(d) && /The owner key in force is on probation, so it cannot acknowledge this/.test(fixOf(d)), `${JSON.stringify({ w, s3 })} | ${apRows(d).join(' | ')} || ${fixOf(d)}`);
}

// 4. LEEWAY_OWNER_PUBKEY pins another key than the owner key in force
{
  const H = scratch('pin');
  const k = child('key', H.env);
  child('start', H.env); older(H);
  const pinOther = { ...H.env, LEEWAY_OWNER_PUBKEY: otherB64 };
  const c = ttyCli(pinOther, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('pin: with LEEWAY_OWNER_PUBKEY on another key the command is refused before the passphrase, nothing written', c.status === 1 && /acknowledge-older refused: LEEWAY_OWNER_PUBKEY pins owner key/.test(c.stderr) && !/Owner passphrase/.test(c.stderr) && acks(H).length === 0, c.stderr.trim().slice(-300));
  const fn = child('fn', pinOther, { CALL: 'ack', SIGNER_FILE: k.file });
  check('pin: acknowledgeOlderRecord refuses too', /acknowledge-older refused: LEEWAY_OWNER_PUBKEY pins owner key/.test(String(fn.error)) && acks(H).length === 0, fn);
  const w = child('fn', H.env, { CALL: 'write', SIGNER_FILE: k.file });
  const s1 = child('start', pinOther);
  const d = doctor(pinOther);
  check('pin: an entry signed with the key in force does not count while the pin differs (start warns, `!` row naming the pin)', Number.isSafeInteger(w.seq) && s1.olderWarned && s1.older?.counts === false && /LEEWAY_OWNER_PUBKEY pins owner key .* only the pinned key acknowledges it/.test(s1.warning) && Boolean(warnRow(d)) && !okRow(d) && /owner key pin/.test(fixOf(d)), `${JSON.stringify({ w, s1 })} | ${apRows(d).join(' | ')} || ${fixOf(d)}`);
  const pinOwn = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s2 = child('start', pinOwn);
  const d2 = doctor(pinOwn);
  check('pin: with the pin on the owner\'s key the same entry counts (quiet start, ✓ row)', !s2.olderWarned && s2.older?.counts === true && Boolean(okRow(d2)), `${JSON.stringify(s2)} | ${apRows(d2).join(' | ')}`);
}

// 5. pure status: what counts, from hand-built entries
{
  const O = await import(SRCURL('ownerstate.js'));
  const kp = crypto.generateKeyPairSync('ed25519');
  const key = kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const rec = { at: '2026-12-25T00:01:00.000Z', head: 'ab'.repeat(32) };
  const tip = { seq: 7, hash: 'cd'.repeat(32) };
  const at = '2026-12-26T00:00:00.000Z';
  const e = { seq: 8, prev: tip.hash, ...ackBody(rec, key, at, signWith(kp.privateKey, payload(rec, key, at, tip, reasonOf(rec))), tip) };
  check('status: the payload this test signs is the one the reader checks (olderAckPayload)', canonical(O.olderAckPayload(rec, key, at, { ledgerTip: tip, by: 'cli', reason: O.olderAckReason(rec) })) === canonical(payload(rec, key, at, tip, reasonOf(rec))));
  const st = (es, o = {}) => O.olderAckStatus(rec, es, { key, ...o });
  check('status: a signed entry in place counts', st([e]).counts === true && st([e]).ack?.seq === 8);
  check('status: ... not on probation, not with another pin, not on a custom path without a pin (unpinned)', st([e], { probation: true }).counts === false && st([e], { pin: otherB64 }).counts === false && st([e], { pin: otherB64 }).notPinned[0] === 8 && st([e], { custom: true }).unpinned === true && st([e], { custom: true }).counts === false && st([e], { custom: true, pin: key }).counts === true);
  check('status: its `reason`, `by`, time or record time rewritten, or the key in force another: it does not count', [{ ...e, reason: 'x' }, { ...e, by: 'agent' }, { ...e, at: '2026-12-26T00:00:01.000Z' }, { ...e, record: { ...e.record, at: 'x' } }].every((x) => st([x]).counts === false && st([x]).bad.length === 1) && st([e], { key: otherB64 }).counts === false);
  check('status: an entry for another record is listed apart, and never counts', st([{ ...e, record: { head: 'ef'.repeat(32), at: rec.at } }]).others[0] === 8 && st([{ ...e, record: { head: 'ef'.repeat(32), at: rec.at } }]).counts === false);
  check('status: an entry no longer after the entry it was signed to follow does not count', st([{ ...e, seq: 9 }]).moved[0]?.seq === 9 && st([{ ...e, prev: 'ee'.repeat(32) }]).counts === false);
  check('status: no record, no head: nothing counts', O.olderAckStatus(null, [e], { key }).counts === false && O.olderAckStatus({ at: rec.at, head: null }, [e], { key }).counts === false);
}

// 6. no MCP tool performs it: only the CLI, the owner state module and the ledger writer name it
{
  const files = [];
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else if (/\.(m?js)$/.test(f.name)) files.push(p); } };
  walk(SRC);
  const users = files.filter((f) => /acknowledgeOlderRecord|recordOlderAcknowledgement|owner_state_older_acknowledged|acknowledge-older/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f).replaceAll('\\', '/')).sort();
  check('no MCP tool: only index.js (the CLI), cliopts.js and clihelp.js (its options and help), console.js (doctor\'s row), ownerstate.js and policy.js name it', JSON.stringify(users) === JSON.stringify(['clihelp.js', 'cliopts.js', 'console.js', 'index.js', 'ownerstate.js', 'policy.js']), users);
  const reg = ['tools.js', 'mcpgateway.js'].map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'));
  check('no MCP tool: the tool registry names no older acknowledgement', !reg.some((t) => /acknowledge-older|acknowledgeOlder|olderAck/.test(t)));
  const h = cli(scratch('help').env, 'owner-state', '--help');
  check('help: `owner-state --help` names acknowledge-older', h.status === 0 && /acknowledge-older/.test(h.stdout + h.stderr), (h.stdout + h.stderr).slice(-400));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed ? `${failed} owner-older-ack check(s) failed` : 'all owner-older-ack checks passed');
process.exit(failed ? 1 : 0);
