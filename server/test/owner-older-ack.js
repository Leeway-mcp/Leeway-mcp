// The owner's acknowledgement of older-version records (1.11, `leeway-mcp owner-state acknowledge-older`). After an older
// Leeway (1.10 or earlier) started on the state folder while LEEWAY_ALLOWLIST_PARTIES was on, every start of this version
// warns and doctor shows a `!` allowlist parties row (red team round 2, N4). An owner who reviewed what that version
// decided and has no change to confirm acknowledges the records with the owner key in force: an
// owner_state_older_acknowledged ledger entry (format 2) naming every older-version record still waiting (their owner state
// heads, and the time each shows). Checked here:
//   - happy path: the warning and the `!` row, no terminal and a wrong typed confirmation refused, the signed entry, then
//     quiet starts and a ✓ row; a second run writes nothing; the owner state head does not move;
//   - refused while the owner state head is still the older record (red team N4-ack R1): a restart of the same older
//     version could then write nothing; after a 1.11 start it is accepted, and an older restart right after the
//     acknowledgement (no 1.11 start between) warns again;
//   - a newer older-version record warns again, and the old acknowledgement (in place, copied after it, or with its heads
//     rewritten) does not silence it; the owner acknowledges the new one;
//   - a record the agent appends (no proof needed for a tightening) never hides an earlier real one: the warning, the
//     prompt and the acknowledgement name every record waiting, the earliest first, with the ledger entry that recorded
//     each; an invalid or future time shows as "an unknown time"; control characters never reach the terminal; an
//     overlong time does not fail after the passphrase (R2, R4, R6);
//   - the CLI signs exactly the records it showed: a record written while the owner types makes it sign nothing (R3);
//   - an acknowledgement signed with an earlier owner key of the history is said apart, not as a forgery (R5);
//   - a wrong key (another key file, another signer, entries signed with another key) acknowledges nothing;
//   - forged entries the agent writes into the state folder (unsigned, a random signature, an owner state file line) are
//     ignored and named; one moved from the place it was signed for does not count;
//   - with the owner key on probation the command and the function refuse, and a signed entry counts for nothing;
//   - with LEEWAY_OWNER_PUBKEY pinning another key the command refuses and a signed entry does not count; with the pin on
//     the owner's key it does;
//   - no MCP tool reaches it; this version's `ledger verify` takes the entry, and with LEEWAY_TEST_OLDER_110 (a folder
//     with a 1.10 server's src/ and node_modules) the older version starts and verifies the ledger with it too.
// The older start is simulated by default: the record 1.10 writes (the state without the switch, its `knows`) and its
// owner_state_changed ledger entry. With LEEWAY_TEST_OLDER_110 the older version's own start runs instead. Offline; every
// install has its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; throwaway owner keys only.
import { spawn, spawnSync } from 'node:child_process';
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
const OLDER_RE = /an older Leeway version \(1\.9\.1 or earlier\) started on this state folder/;
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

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
  const v = ev.olderRecord;
  out({ olderWarned: Boolean(w), warning: w, older: v ? { heads: v.recs.map((r) => r.head), shown: v.recs.map((r) => r.shownAt), ledger: v.recs.map((r) => r.ledger?.seq ?? null), pending: v.pending.map((r) => r.head), counts: v.counts, reviewSeq: v.reviewSeq } : null, head: ev.head, probation: Boolean(t?.probation), ap: O.flagOn(ev.accepted?.limits, 'allowlistParties') });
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
  // the record 1.10 writes at its start: the state it is configured with, which has no allowlistParties field, its `knows`
  // (1.6.0 to 1.10 name only the reservation TTL), and the owner_state_changed ledger entry naming the new head. AT: the
  // agent's own record instead (a time it picks, no ledger entry)
  const O = await import(SRCURL('ownerstate.js'));
  const P = await import(SRCURL('policy.js'));
  const ev = O.evaluateOwnerState();
  const recs = ev.records.filter((r) => !r.computedHere);
  const f = O.fold(recs);
  const s = JSON.parse(JSON.stringify(f.accepted));
  delete s.limits.allowlistParties;
  const agent = process.env.AT != null;
  const r = { v: 1, at: agent ? JSON.parse(process.env.AT) : new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: [...O.LEGACY_KNOWS] };
  fs.appendFileSync(ev.file, JSON.stringify(r) + '\n');
  const f2 = O.fold([...recs, r]);
  if (!agent) P.recordEvent('owner_state_changed', { target: f2.head, reason: 'tightened (simulated 1.10 start)' });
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
  const view = () => { const ev = O.evaluateOwnerState(); const recs = ev.records.filter((r) => !r.computedHere); return O.olderAckView(O.fold(recs), { records: recs }); };
  if (process.env.CALL === 'ack') { try { res.r = O.acknowledgeOlderRecord({ signer, ...(process.env.EXPECT && { expect: JSON.parse(process.env.EXPECT) }) }); } catch (e) { res.error = e.message; } }
  if (process.env.CALL === 'write') {
    // a correctly signed entry for the records waiting, written directly (no probation, pin or head check)
    const records = O.olderAckRecords(view());
    const key = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
    const at = new Date().toISOString(), ledgerTip = P.ledgerTipNow(), reason = O.olderAckReason(records);
    const payload = O.olderAckPayload(records, key, at, { ledgerTip, by: 'cli', reason });
    try { res.seq = P.recordOlderAcknowledgement({ records, key, proof: W.proofFor(signer, payload), at, by: 'cli', reason, ledgerTip }).seq; } catch (e) { res.error = e.message; }
  }
  if (process.env.CALL === 'view') { const v = view(); res.records = O.olderAckRecords(v); res.headIsOlder = v.headIsOlder; }
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-older-ack-'));
const FAKE_TTY = pathToFileURL(path.resolve(path.dirname(SELF), 'fixtures', 'fake-tty.mjs')).href;
const ENTRY = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 900)}` : ''}`); if (cond) passed++; else failed++; };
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
// a record the agent appends itself (shaped as 1.10 writes it, a time it picks, no ledger entry)
const agentRecord = (H, at) => child('older', H.env, { AT: JSON.stringify(at) });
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
const payload = (records, key, at, tip, reason) => ({ t: 'leeway-older-ack', v: 2, records, key, at, ledgerTip: tip, by: 'cli', reason });
const reasonOf = (records) => `${records.length} older-version record(s) acknowledged by the owner, the last at owner state head ${records.at(-1).head.slice(0, 16)}`;
const ackBody = (records, key, at, sig, tip = null, reason = reasonOf(records)) => ({ at, day: at.slice(0, 10), kind: 'owner_state_older_acknowledged', by: 'cli', records, key, ...(tip && { ledgerTip: tip }), reason, ...(sig !== undefined && { proof: { via: 'owner', sig } }) });
const signWith = (priv, p) => crypto.sign(null, Buffer.from(canonical(p)), priv).toString('base64');
const apRows = (o) => String(o).split('\n').filter((l) => /^\s*[✓!✗]\s+allowlist parties/.test(l));
const warnRow = (o) => apRows(o).find((l) => /^\s*!\s+allowlist parties\s+an older Leeway version \(1\.9\.1 or earlier\) started on this state folder/.test(l)) ?? null;
const okRow = (o) => apRows(o).find((l) => /^\s*✓\s+allowlist parties\s+an older Leeway version \(1\.9\.1 or earlier\) started on this state folder at .* acknowledged by the owner on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(ledger entry \d+, owner key [0-9A-F:]+\)\. A later decision of an older version warns again: every entry Leeway 1\.14\.0 and later writes carries the ledger marker/.test(l)) ?? null;
const doctor = (env) => cli(env, 'doctor').stdout;
// the fix line under a `!` row (doctor prints it on the next line)
const fixOf = (o) => { const ls = String(o).split('\n'); const i = ls.findIndex((l) => /^\s*!\s+allowlist parties\s+an older Leeway/.test(l)); return i >= 0 ? ls.slice(i + 1, i + 3).join(' ') : ''; };
const other = crypto.generateKeyPairSync('ed25519');
const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const otherPem = other.privateKey.export({ format: 'pem', type: 'pkcs8' });
const ACK_INPUT = `acknowledge older\n${PASS}\n`;
const HEAD_OLDER = /acknowledge-older refused: the owner state head is still the record the older version wrote/;
const minute = (at) => at.slice(0, 16).replace('T', ' ');
if (OLDER) console.log(`- older starts: the older version's own (${OLDER})`); else console.log('- older starts: simulated (set LEEWAY_TEST_OLDER_110 to a 1.10 server folder for its own)');

// 1. happy path, then a newer older-version record and replays of the old acknowledgement
{
  const H = scratch('happy');
  const k = child('key', H.env);
  const s1 = child('start', H.env);
  check('setup: the first start anchors the owner key (not on probation) with the switch on, and does not warn', typeof k.publicKey === 'string' && s1.ap === true && s1.probation === false && !s1.olderWarned, { k, s1 });
  const o1 = older(H);
  const s2 = child('start', H.env);
  check('an older start while the switch is on: the next start warns, naming that record and the ledger entry that recorded it', o1.ok === true && s2.olderWarned && s2.older?.heads.length === 1 && s2.older.counts === false && Number.isSafeInteger(s2.older.ledger[0]) && /owner-state acknowledge-older/.test(s2.warning) && s2.older.reviewSeq <= s2.older.ledger[0] && new RegExp(`review from ledger entry ${s2.older.reviewSeq}`).test(s2.warning), { o1, s2 });
  const headA = s2.older.heads[0];
  let d = doctor(H.env);
  check('doctor: the `!` allowlist parties row, its fix naming `owner-state acknowledge-older`', Boolean(warnRow(d)) && !okRow(d) && /run `leeway-mcp owner-state acknowledge-older` in your own terminal/.test(fixOf(d)), apRows(d).join(' | ') + ' || ' + fixOf(d));
  const before = readLines(H.L).length;
  const nt = cli(H.env, 'owner-state', 'acknowledge-older');
  check('no terminal: `owner-state acknowledge-older` is refused, nothing written', nt.status === 1 && /owner-state acknowledge-older is read from a terminal only \(stdin is not a TTY\)/.test(nt.stderr) && readLines(H.L).length === before, nt.stderr.trim().slice(-300));
  const no = ttyCli(H.env, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-older');
  check('terminal: a wrong typed confirmation acknowledges nothing', no.status === 1 && /not acknowledged: nothing was changed/.test(no.stderr) && /OLDER VERSION: an older Leeway \(1\.9\.1 or earlier\) recorded the owner state/.test(no.stderr) && new RegExp(`owner state head ${headA.slice(0, 12)}`).test(no.stderr) && acks(H).length === 0, no.stderr.trim().slice(-500));
  const yes = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const a1 = acks(H).at(-1);
  check('terminal: the owner acknowledges it (typed confirmation, owner passphrase), and the output names what was signed', yes.status === 0 && /Acknowledged: ledger entry \d+ \(owner_state_older_acknowledged, signed with owner key [0-9A-F:]+\) names 1 older-version record/.test(yes.stdout) && yes.stdout.includes(headA.slice(0, 12)), `${yes.stdout.trim()} | ${yes.stderr.trim().slice(-400)}`);
  check('the ledger records the signed entry naming that record\'s head, right after the entry it was signed to follow', a1 && a1.records?.length === 1 && a1.records[0].head === headA && typeof a1.records[0].at === 'string' && a1.key === k.publicKey && a1.proof?.via === 'owner' && a1.ledgerTip?.seq === a1.seq - 1 && a1.ledgerTip?.hash === a1.prev, a1);
  const s3 = child('start', H.env);
  check('after it: the next start does not warn, and the owner state head did not move', !s3.olderWarned && s3.older?.counts === true && s3.head === s2.head && s3.ap === true, s3);
  d = doctor(H.env);
  check('doctor: a ✓ allowlist parties row (acknowledged by the owner, the entry and the key; a later recording start warns again)', Boolean(okRow(d)) && !warnRow(d), apRows(d).join(' | '));
  const n0 = readLines(H.L).length;
  const again = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('a second run says it is acknowledged already and writes nothing', again.status === 0 && /Already acknowledged: ledger entry \d+/.test(again.stdout) && readLines(H.L).length === n0, again.stdout.trim() + again.stderr.trim().slice(-300));
  const v = cli(H.env, 'ledger', 'verify');
  check('this version\'s `ledger verify` takes the entry', v.status === 0, (v.stdout + v.stderr).slice(-300));

  // a newer older-version record, right after the acknowledgement (no 1.11 start between): it warns again (R1)
  const o2 = older(H);
  const s4 = child('start', H.env);
  check('replay (R1): an older start right after the acknowledgement writes a new record, and the next start warns for it alone', o2.ok === true && s4.olderWarned && s4.older?.heads.length === 1 && s4.older.heads[0] !== headA && s4.older.pending.length === 2 && s4.older.counts === false, { o2, s4 });
  const headB = s4.older.heads[0];
  d = doctor(H.env);
  check('replay: doctor shows `!` again for the new record (no ✓)', Boolean(warnRow(d)) && !okRow(d) && warnRow(d).includes(headB.slice(0, 12)) && !warnRow(d).includes(headA.slice(0, 12)), apRows(d).join(' | '));
  // the old acknowledgement copied after the new record, as anything running as the OS user can (re-chained at the end)
  const { seq: _s, prev: _p, hash: _h, ...copy } = a1;
  const c1 = appendRaw(H.L, copy);
  // ... and with its heads rewritten to the new record's (the signature covers them)
  const c2 = appendRaw(H.L, { ...copy, records: [{ head: headB, at: a1.records[0].at }] });
  const s5 = child('start', H.env);
  check('replay: the old acknowledgement copied after the new record, as is or with the head rewritten, does not silence it', s5.olderWarned && s5.older?.heads[0] === headB && new RegExp(`ledger entry ${c2.seq} claims to acknowledge these records but is not signed`).test(s5.warning) && new RegExp(`entr(y|ies) [0-9, ]*${c1.seq}`).test(s5.warning), s5);
  const yes2 = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s6 = child('start', H.env);
  d = doctor(H.env);
  check('replay: the review of the new record starts no later than the acknowledgement that covered the old one', s5.older.reviewSeq <= a1.seq && new RegExp(`review from ledger entry ${s5.older.reviewSeq}`).test(s5.warning), { review: s5.older.reviewSeq, ack: a1.seq });
  check('replay: the owner acknowledges the new record (that one only); quiet again, ✓ row', yes2.status === 0 && acks(H).at(-1).records.length === 1 && acks(H).at(-1).records[0].head === headB && !s6.olderWarned && Boolean(okRow(d)), `${yes2.stderr.slice(-300)} | ${JSON.stringify(s6)} | ${apRows(d).join(' | ')}`);
  if (OLDER) {
    // the older version on a ledger and owner state holding these entries: it starts, and its own `ledger verify` passes
    const o3 = older(H);
    const ov = spawnSync(process.execPath, [path.join(OLDER, 'src', 'index.js'), 'ledger', 'verify'], { env: H.env, encoding: 'utf8', timeout: 120000, input: '' });
    const s7 = child('start', H.env);
    check('older reader: the older version starts and its `ledger verify` passes with the acknowledgement entries', o3.ok === true && ov.status === 0 && s7.olderWarned && s7.older?.heads[0] !== headB, { o3, ov: (ov.stdout + ov.stderr).slice(-300), s7 });
  } else console.log('- older reader of the acknowledgement entry: skipped (set LEEWAY_TEST_OLDER_110)');
}

// 2. R1: refused while the owner state head is the older record itself
{
  const H = scratch('head-older');
  const k = child('key', H.env);
  child('start', H.env); older(H);
  const fn = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: k.file });
  const c = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const d = doctor(H.env);
  check('R1: with the older record still the owner state head, the function and the command refuse (before the passphrase), nothing written', HEAD_OLDER.test(String(fn.error)) && c.status === 1 && HEAD_OLDER.test(c.stderr) && /Start this version once with LEEWAY_ALLOWLIST_PARTIES=on first/.test(c.stderr) && /If it still refuses after such a start, something running as your OS user \(the agent\?\) is appending records/.test(c.stderr) && !/Owner passphrase/.test(c.stderr) && acks(H).length === 0 && /after one start of this version with LEEWAY_ALLOWLIST_PARTIES=on/.test(fixOf(d)), `${JSON.stringify(fn)} | ${c.stderr.trim().slice(-300)} | ${fixOf(d)}`);
  child('start', H.env);
  const ok = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('R1: after one start of this version it is accepted', ok.status === 0 && acks(H).length === 1, ok.stderr.trim().slice(-300));
}

// 3. R2, R4, R6: a record the agent appends cannot hide an earlier real one; its time is checked and cleaned
{
  const H = scratch('misdirect');
  child('key', H.env); child('start', H.env);
  older(H);
  const s1 = child('start', H.env);
  const headR = s1.older.heads[0], atR = s1.older.shown[0], seqR = s1.older.ledger[0];
  const future = new Date(Date.now() + 20 * 86400_000).toISOString();
  const ag = agentRecord(H, future);
  const s2 = child('start', H.env);
  check('R2: after the agent appends an older-shaped record with a future time, the warning still names the real one first, with its time and ledger entry', ag.ok === true && s2.olderWarned && s2.older?.heads.length === 2 && s2.older.heads[0] === headR && s2.warning.includes(`at ${minute(atR)} UTC`) && !s2.warning.includes(minute(future)) && s2.older.reviewSeq <= seqR && new RegExp(`review from ledger entry ${s2.older.reviewSeq}`).test(s2.warning) && /at an unknown time \(it could not be validated: see the ledger entry\), no ledger entry records it/.test(s2.warning) && s2.older.shown[1] === null, { s2, atR, future });
  const c = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const a = acks(H).at(-1);
  check('R2: the prompt lists both records and the ack signs both heads (the real one\'s time, null for the future one)', c.status === 0 && c.stderr.includes(headR.slice(0, 12)) && c.stderr.includes(s2.older.heads[1].slice(0, 12)) && c.stderr.includes(`Review the ledger from ledger entry ${s2.older.reviewSeq} first`) && a?.records?.length === 2 && a.records[0].head === headR && a.records[0].at === atR && a.records[1].at === null, `${c.stderr.slice(-600)} | ${JSON.stringify(a?.records)}`);
  // an acknowledgement of the agent's record alone (signed directly) would not cover the real one
  const H2 = scratch('misdirect-partial');
  const k2 = child('key', H2.env); child('start', H2.env); older(H2); child('start', H2.env);
  const recsR = child('fn', H2.env, { CALL: 'view' }).records;
  agentRecord(H2, future); child('start', H2.env);
  const all = child('fn', H2.env, { CALL: 'view' }).records;
  const priv2 = (await import(SRCURL('owner.js'))).unlockKeyFile(PASS, k2.file);
  const only = [all[1]], at = new Date().toISOString(), tip = tipOf(H2.L);
  appendRaw(H2.L, ackBody(only, k2.publicKey, at, signWith(priv2, payload(only, k2.publicKey, at, tip, reasonOf(only))), tip));
  const s3 = child('start', H2.env);
  check('R2: an owner-signed acknowledgement naming only the agent\'s record leaves the real one waiting', recsR.length === 1 && all.length === 2 && s3.olderWarned && s3.older?.heads.length === 1 && s3.older.heads[0] === recsR[0].head, { recsR, all, s3 });
  // R4: control characters in the record's time never reach the terminal; R6: an overlong time does not fail after the passphrase
  for (const [label, bad] of [['R4: escape sequences', '\u001b[2K\u001b[1A\u001b[2K'], ['R6: an 80-character time', 'x'.repeat(80)]]) {
    const H3 = scratch(`at-${label.slice(0, 2)}`);
    child('key', H3.env); child('start', H3.env); older(H3); child('start', H3.env);
    agentRecord(H3, bad); child('start', H3.env);
    const c3 = ttyCli(H3.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
    const d3 = doctor(H3.env);
    const a3 = acks(H3).at(-1);
    check(`${label} in a record: no raw control characters in the prompt or doctor, the time shows as unknown, and the acknowledgement is written`, !CTRL.test(c3.stderr) && !CTRL.test(apRows(d3).join('\n')) && c3.status === 0 && a3?.records?.length === 2 && a3.records[1].at === null && /an unknown time \(its time could not be validated: the ledger entry is what a Leeway start wrote\)/.test(c3.stderr) && !/something running as your OS user may have written it/.test(c3.stderr), `${JSON.stringify(c3.stderr.slice(-500))} | ${JSON.stringify(a3?.records)}`);
  }
}

// 3b. P1 (red team round 2, poc-r2-pointer A and B): a record only the agent wrote cannot move the review start past the
// older version's decisions, whether by its time (a few minutes ahead, inside the skew) or by an owner_state_changed line
// naming it, appended after the decisions. The older start finds its own state in force and writes nothing (with
// LEEWAY_TEST_OLDER_110 it runs; simulated, nothing is written either); the decisions are stand-in ledger entries
for (const v of ['A', 'B']) {
  const H = scratch(`pointer-${v}`);
  child('key', H.env); child('start', H.env);
  const ag = agentRecord(H, v === 'A' ? new Date(Date.now() + 4 * 60_000).toISOString() : new Date().toISOString());
  if (OLDER) older(H);
  const firstDecision = (readLines(H.L).at(-1)?.seq ?? 0) + 1;
  for (let i = 0; i < 3; i++) appendRaw(H.L, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'policy_denied', reason: `stand-in for an older-version decision ${i}` });
  if (v === 'B') appendRaw(H.L, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'owner_state_changed', target: ag.head, reason: 'forged pointer' });
  const st = child('start', H.env);
  const c = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const rv = /Review the ledger from ledger entry (\d+) first/.exec(c.stderr);
  check(`P1 ${v}: the review starts at or before the first older-version decision (start warning and the prompt)`, st.olderWarned && Number.isSafeInteger(st.older?.reviewSeq) && st.older.reviewSeq < firstDecision && new RegExp(`review from ledger entry ${st.older.reviewSeq}`).test(st.warning) && rv && Number(rv[1]) < firstDecision, { firstDecision, review: st.older?.reviewSeq, ledger: st.older?.ledger, cli: rv?.[1], err: c.stderr.slice(-300) });
}

// 4. R3: the CLI signs the records it showed; a record written while the owner types makes it sign nothing
{
  const H = scratch('toctou');
  const k = child('key', H.env); child('start', H.env); older(H); child('start', H.env);
  const shown = child('fn', H.env, { CALL: 'view' }).records;
  const p = spawn(process.execPath, ['--import', FAKE_TTY, ENTRY, 'owner-state', 'acknowledge-older'], { env: H.env });
  let err = '', so = '', stage = 0;
  p.stderr.on('data', (b) => {
    err += b.toString();
    if (stage === 0 && /Type "acknowledge older"/.test(err)) { stage = 1; older(H); p.stdin.write('acknowledge older\n'); }
    if (stage === 1 && /Owner passphrase/.test(err)) { stage = 2; p.stdin.write(`${PASS}\n`); p.stdin.end(); }
  });
  p.stdout.on('data', (b) => { so += b.toString(); });
  const code = await new Promise((ok) => p.on('exit', ok));
  check('R3: an older start while the prompt waits: the CLI signs nothing and says the records changed', code === 1 && /the older-version records changed while you were typing/.test(err) && acks(H).length === 0, `${code} | ${err.slice(-400)} | ${so}`);
  child('start', H.env);
  const fn = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: k.file, EXPECT: JSON.stringify(shown) });
  check('R3: acknowledgeOlderRecord with `expect` of an earlier view refuses too', /the older-version records changed while you were typing/.test(String(fn.error)) && acks(H).length === 0, fn);
  const now = child('fn', H.env, { CALL: 'view' }).records;
  const ok = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: k.file, EXPECT: JSON.stringify(now) });
  check('R3: with `expect` of what waits now it signs exactly those records', ok.r && canonical(ok.r.records) === canonical(now) && canonical(acks(H).at(-1).records) === canonical(now) && now.length === 2, { ok, now });
}

// 5. a wrong key, and forged entries the agent writes into the state folder
{
  const H = scratch('wrong');
  const k = child('key', H.env);
  child('start', H.env); older(H);
  const s1 = child('start', H.env);
  const recs = [{ head: s1.older.heads[0], at: s1.older.shown[0] }];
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
  const f1 = appendRaw(H.L, ackBody(recs, k.publicKey, at));
  const f2 = appendRaw(H.L, ackBody(recs, k.publicKey, at, crypto.randomBytes(64).toString('base64')));
  let tip = tipOf(H.L);
  const f3 = appendRaw(H.L, ackBody(recs, otherB64, at, signWith(other.privateKey, payload(recs, otherB64, at, tip, reasonOf(recs))), tip));
  tip = tipOf(H.L);
  const f4 = appendRaw(H.L, ackBody(recs, k.publicKey, at, signWith(other.privateKey, payload(recs, k.publicKey, at, tip, reasonOf(recs))), tip));
  // a line in the owner state file shaped as an acknowledgement (no such record kind exists there)
  fs.appendFileSync(H.OS, JSON.stringify({ v: 1, at, kind: 'older_acknowledged', head: recs[0].head, key: k.publicKey, proof: { via: 'owner', sig: 'x' } }) + '\n');
  const s2 = child('start', H.env);
  const bad = [f1, f2, f3, f4].map((e) => e.seq);
  check('forged: unsigned, badly signed and other-key entries, and an owner state file line, are ignored: the start still warns and names them', s2.olderWarned && s2.older?.heads[0] === recs[0].head && s2.older.counts === false && new RegExp(`ledger entries ${bad.join(', ')} claim to acknowledge these records but are not signed with the owner key in force`).test(s2.warning), s2);
  const d = doctor(H.env);
  check('forged: doctor keeps the `!` row and names the entries', Boolean(warnRow(d)) && !okRow(d) && new RegExp(`ledger entries ${bad.join(', ')} claim`).test(warnRow(d)), apRows(d).join(' | '));
  // an entry signed with the owner key but not at the place it was signed for (signed to follow an earlier entry)
  const W = await import(SRCURL('owner.js'));
  const priv = W.unlockKeyFile(PASS, k.file);
  const early = readLines(H.L).at(-3);
  const mt = { seq: early.seq, hash: early.hash };
  const m = appendRaw(H.L, ackBody(recs, k.publicKey, at, signWith(priv, payload(recs, k.publicKey, at, mt, reasonOf(recs))), mt));
  const s3 = child('start', H.env);
  check('moved: an owner-signed entry not right after the entry it was signed to follow does not count', s3.olderWarned && new RegExp(`ledger entry ${m.seq} acknowledges them but is no longer where it was signed`).test(s3.warning), s3);
  // the owner can still acknowledge it with the right key; the forged entries change nothing about that
  const ok = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s4 = child('start', H.env);
  check('the right key still acknowledges it after the forged entries', ok.status === 0 && !s4.olderWarned && s4.older?.counts === true, `${ok.stderr.slice(-300)} | ${JSON.stringify(s4)}`);
}

// 6. probation: a first start with no key and no Telegram, then a key (adopted, unconfirmed)
{
  const H = scratch('probation');
  const s0 = child('start', H.env);
  child('key', H.env);
  const s1 = child('start', H.env);
  older(H);
  const s2 = child('start', H.env);
  check('probation: the adopted key is on probation, the switch stays on, and the older start warns', s1.probation === true && s2.probation === true && s2.ap === true && s2.olderWarned && /on probation, so it cannot acknowledge them/.test(s2.warning), { s0, s1, s2 });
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

// 7. LEEWAY_OWNER_PUBKEY pins another key than the owner key in force
{
  const H = scratch('pin');
  const k = child('key', H.env);
  child('start', H.env); older(H); child('start', H.env);
  const pinOther = { ...H.env, LEEWAY_OWNER_PUBKEY: otherB64 };
  const c = ttyCli(pinOther, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('pin: with LEEWAY_OWNER_PUBKEY on another key the command is refused before the passphrase, nothing written', c.status === 1 && /acknowledge-older refused: LEEWAY_OWNER_PUBKEY pins owner key/.test(c.stderr) && !/Owner passphrase/.test(c.stderr) && acks(H).length === 0, c.stderr.trim().slice(-300));
  const fn = child('fn', pinOther, { CALL: 'ack', SIGNER_FILE: k.file });
  check('pin: acknowledgeOlderRecord refuses too', /acknowledge-older refused: LEEWAY_OWNER_PUBKEY pins owner key/.test(String(fn.error)) && acks(H).length === 0, fn);
  const w = child('fn', H.env, { CALL: 'write', SIGNER_FILE: k.file });
  const s1 = child('start', pinOther);
  const d = doctor(pinOther);
  check('pin: an entry signed with the key in force does not count while the pin differs (start warns, `!` row naming the pin)', Number.isSafeInteger(w.seq) && s1.olderWarned && s1.older?.counts === false && /LEEWAY_OWNER_PUBKEY pins owner key .* only the pinned key acknowledges them/.test(s1.warning) && Boolean(warnRow(d)) && !okRow(d) && /owner key pin/.test(fixOf(d)), `${JSON.stringify({ w, s1 })} | ${apRows(d).join(' | ')} || ${fixOf(d)}`);
  const pinOwn = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s2 = child('start', pinOwn);
  const d2 = doctor(pinOwn);
  check('pin: with the pin on the owner\'s key the same entry counts (quiet start, ✓ row)', !s2.olderWarned && s2.older?.counts === true && Boolean(okRow(d2)), `${JSON.stringify(s2)} | ${apRows(d2).join(' | ')}`);
}

// 8. pure status: what counts, from hand-built entries (red team poc-status, format 2)
{
  const O = await import(SRCURL('ownerstate.js'));
  const kp = crypto.generateKeyPairSync('ed25519');
  const key = kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const pending = [{ at: '2026-12-25T00:01:00.000Z', head: 'ab'.repeat(32), prevAt: '2026-12-25T00:00:00.000Z' }];
  const recs = [{ head: pending[0].head, at: pending[0].at }];
  const tip = { seq: 7, hash: 'cd'.repeat(32) };
  const at = '2026-12-26T00:00:00.000Z';
  const e = { seq: 8, prev: tip.hash, ...ackBody(recs, key, at, signWith(kp.privateKey, payload(recs, key, at, tip, reasonOf(recs))), tip) };
  check('status: the payload this test signs is the one the reader checks (olderAckPayload, format 2)', canonical(O.olderAckPayload(recs, key, at, { ledgerTip: tip, by: 'cli', reason: O.olderAckReason(recs) })) === canonical(payload(recs, key, at, tip, reasonOf(recs))));
  const st = (es, o = {}) => O.olderAckStatus(pending, es, { key, ...o });
  const covers = (x) => x.covered.has(pending[0].head);
  check('status: a signed entry in place covers the record', covers(st([e])) && st([e]).acks[0]?.seq === 8);
  check('status: ... not on probation, not with another pin, not on a custom path without a pin (unpinned)', !covers(st([e], { probation: true })) && !covers(st([e], { pin: otherB64 })) && st([e], { pin: otherB64 }).notPinned[0] === 8 && st([e], { custom: true }).unpinned[0] === 8 && !covers(st([e], { custom: true })) && covers(st([e], { custom: true, pin: key })));
  check('status: its `reason`, `by`, time or a record\'s time rewritten, or the key in force another: it does not count', [{ ...e, reason: 'x' }, { ...e, by: 'agent' }, { ...e, at: '2026-12-26T00:00:01.000Z' }, { ...e, records: [{ ...recs[0], at: null }] }].every((x) => !covers(st([x])) && st([x]).bad.length === 1) && !covers(st([e], { key: otherB64 })));
  check('status: an entry for another record is listed apart, and never counts', st([{ ...e, records: [{ head: 'ef'.repeat(32), at: null }] }]).others[0] === 8 && !covers(st([{ ...e, records: [{ head: 'ef'.repeat(32), at: null }] }])));
  check('status: an entry no longer after the entry it was signed to follow does not count', st([{ ...e, seq: 9 }]).moved[0]?.seq === 9 && !covers(st([{ ...e, prev: 'ee'.repeat(32) }])));
  // cross-protocol: owner signatures over other payload kinds placed as the proof (red team poc-status)
  const others = {
    'setup-ack v2': O.setupAckPayload({ seq: 7, hash: tip.hash, upstream: 1 }, key, at, { ledgerTip: tip, by: 'cli' }),
    'older-ack format 1': { t: 'leeway-older-ack', v: 1, record: recs[0], key, at, ledgerTip: tip, by: 'cli', reason: reasonOf(recs) },
    'older-ack without t': (() => { const { t: _t, ...p } = payload(recs, key, at, tip, reasonOf(recs)); return p; })(),
  };
  check('status: owner signatures over other payloads (setup-ack, format 1, no `t`) do not count', Object.values(others).every((p) => !covers(st([{ ...e, proof: { via: 'owner', sig: signWith(kp.privateKey, p) } }]))));
  check('status: field encodings (head upper case, by upper case, +00:00 time, a string tip seq, proof.via Owner) do not count', [{ records: [{ ...recs[0], head: recs[0].head.toUpperCase() }] }, { by: 'CLI' }, { at: '2026-12-26T00:00:00+00:00' }, { ledgerTip: { seq: '7', hash: tip.hash } }, { proof: { ...e.proof, via: 'Owner' } }].every((v) => !covers(st([{ ...e, ...v }]))));
  // R5: signed with an earlier owner key of this history: said apart, neutral wording, never counted
  const kp2 = crypto.generateKeyPairSync('ed25519');
  const key2 = kp2.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const r5 = O.olderAckStatus(pending, [e], { key: key2, earlierKeys: [key] });
  const w5 = O.olderUnenforcedWarning({ pending, recs: pending.map((r) => ({ ...r, shownAt: r.at, ledger: null })), status: r5, counts: false });
  check('R5: an entry signed with an earlier owner key is reported as `earlier`, not as a forgery', r5.earlier[0]?.seq === 8 && r5.bad.length === 0 && !covers(r5) && /signed with an earlier owner key of this owner state/.test(w5) && !/something running as your OS user did/.test(w5.slice(w5.indexOf('review from'))), w5.slice(-400));
  // hands-on review 1.11, N4 and N5: a full stop before "Older-version record", a review that starts before the older
  // start says why (the text only: reviewSeq is unchanged), and the doctor row's "(1 record)"
  const n5 = (reviewSeq) => O.olderUnenforcedWarning({ pending, recs: pending.map((r) => ({ ...r, shownAt: r.at, ledger: { seq: 21 } })), status: r5, counts: false, reviewSeq });
  check('N5: the start warning has a full stop before "Older-version record"', /AGENT_PROOF\.md\. Older-version record/.test(n5(1)), n5(1).slice(0, 1200));
  check('N5: review from an entry before the older start says why; from the older start itself, no note', /review from ledger entry 1\b[^]*\. Ledger entry 1 is the last owner state only the owner could have written \(such as the anchor/.test(n5(1)) && /review from ledger entry 21\b/.test(n5(21)) && !/is the last owner state only the owner/.test(n5(21)) && O.olderReviewWhy({ reviewSeq: 1, recs: [{ ledger: null }] }) === '', n5(1).slice(n5(1).indexOf('review from'), n5(1).indexOf('review from') + 400));
  const n4 = O.olderAckRow({ counts: true, pending: pending.slice(0, 1), recs: [], status: { acks: [{ at: '2026-12-26T11:00:00.000Z', seq: 9 }] } });
  check('N4: the doctor row says "(1 record)", not "(1 record(s))"', n4.ok === true && /\(1 record\)/.test(n4.text) && !/record\(s\)/.test(n4.text), n4.text);
  // the time a record shows (R2, R6)
  const now = Date.parse('2026-12-26T12:00:00Z');
  check('shown time: a valid ISO time shows; a future one, one before the entry ahead of it, a non-ISO or overlong one shows as unknown', O.olderShownAt({ at: '2026-12-26T11:00:00.000Z' }, now) === '2026-12-26T11:00:00.000Z' && O.olderShownAt({ at: '2026-12-27T11:00:00.000Z' }, now) === null && O.olderShownAt({ at: '2026-12-26T10:00:00.000Z', prevAt: '2026-12-26T11:00:00.000Z' }, now) === null && O.olderShownAt({ at: '2026-12-26 11:00' }, now) === null && O.olderShownAt({ at: 'x'.repeat(80) }, now) === null);
}

// 9. no MCP tool performs it: only the CLI, the owner state module and the ledger writer name it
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
