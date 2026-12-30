// The ledger marker (1.12, red team N4 round 2, V1). Leeway 1.12 and later put `lw: 1` on every ledger entry they write
// (team entries excepted); a start warns, and doctor shows a `!` allowlist parties row, for decision entries without it
// after the ledger's first marked entry while LEEWAY_ALLOWLIST_PARTIES was on: an older version decided them, whether or
// not its start recorded anything in the owner state. Checked here:
//   - a pure 1.12 history never warns, and every entry but the team entries carries the marker right after its seq;
//   - V1: the agent appends an older-shaped no-op owner state record, an older version starts (it records nothing) and
//     decides, the agent restores the owner state file: the next start warns and names the ledger entries; the owner
//     acknowledges them (`owner-state acknowledge-older`, format 3: the ranges are signed); a later older decision warns
//     again for itself alone, and the old acknowledgement, copied after it, does not cover it;
//   - with real older trees (LEEWAY_TEST_OLDER_110: a 1.10 server folder with src/ and node_modules; LEEWAY_TEST_OLDER_191:
//     1.9.1): the same with the older version's own start (and its firewall's follow start) and its own decisions; the
//     older version still reads and verifies the marked ledger (its `ledger verify`), acknowledgement entries included;
//   - an upgrade: the older version's entries before the first marked entry never warn (LEEWAY_TEST_OLDER_110 / _191, and
//     LEEWAY_TEST_OLDER_111 for a 1.11 server, after which this version writes `ledger_marked` at its start); simulated
//     without them on a hand-built ledger;
//   - the switch: older decisions while it was off never warn, also after it is turned on later; on in force when they
//     began, or turned on during them, they do;
//   - what the agent can write: marked lines after the older entries hide nothing; an older entry re-marked in place is a
//     ledger rewrite (ledgerRewind); unsigned, re-signed, stripped (format 3 to 2) or widened acknowledgements count for
//     nothing; a range past the acknowledgement's own place is refused; past 32 ranges one acknowledgement signs the
//     oldest 32 and a second the rest; `expect` of an earlier view signs nothing;
//   - the clearing rules (unmarkedRunsOf): an owner-state reset accepted while the owner key anchored after it is confirmed, when a new
//     anchoring follows; without an owner key, a Telegram confirmation of a change held after the range; opt-out records
//     (by time on a custom ledger path); with an owner key a confirmation clears nothing, nor does a forged reset;
//   - the hands-on review (section 9): R1 a confirmation after an unseen older decision, R2/R2b a forged or agent-typed
//     reset, R3b an unended last line at the upgrade start, left or cut off, and a crash-torn line (the era, lwSince,
//     is kept outside the ledger too; such a line is left as 1.11 leaves it); R3c/F7 an older version's owner-state reset
//     in that window (the era files, ledger.era.json and era-<id>.json, keep the era; the unmarked reset counts as an older
//     decision), and that no older version (1.11, 1.10, 1.9.1, LEEWAY_TEST_OLDER_153 / _152) touches the era files.
// Offline; every install has its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; throwaway owner keys only.
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const SRCURL = (f, base = SRC) => pathToFileURL(path.join(base, f)).href;
const MODE = process.argv[2] || 'main';
const PASS = 'correct horse battery staple';
const LIST = '0x' + 'aa'.repeat(20);
const out = (o) => console.log('@@' + JSON.stringify(o));
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const UNMARKED_RE = /an older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: decision entries without the ledger marker/;
const OLDER = { '1.10': process.env.LEEWAY_TEST_OLDER_110 || null, '1.9.1': process.env.LEEWAY_TEST_OLDER_191 || null };
const OLDER_111 = process.env.LEEWAY_TEST_OLDER_111 || null;
const OLDER_15 = { '1.5.2': process.env.LEEWAY_TEST_OLDER_152 || null, '1.5.3': process.env.LEEWAY_TEST_OLDER_153 || null };

/* ---------------- children (each runs in the scratch environment it is given) ---------------- */
if (MODE === 'key') {
  const W = await import(SRCURL('owner.js'));
  const k = W.initOwnerKey(PASS, process.env.KEY_OUT || undefined);
  out({ publicKey: k.publicKey, file: k.file });
  process.exit(0);
}
if (MODE === 'start') {
  // one start of a version (this one, or OLDER_SRC's), as the server does it; FOLLOW=1: the firewall's follow start
  const base = process.env.OLDER_SRC || SRC;
  const O = await import(SRCURL('ownerstate.js', base));
  let ev;
  try { ev = O.evaluateOwnerState({ write: true, follow: process.env.FOLLOW === '1' }); } catch (e) { out({ error: e.message }); process.exit(0); }
  if (base === SRC) { const T = await import(SRCURL('ownertrust.js')); T.applyOwnerStateWithTrust(ev); } else O.applyOwnerState(ev);
  const v = ev.olderRecord;
  const w = (ev.warnings ?? []).find((x) => UNMARKED_RE.test(x)) ?? null;
  const resetNamesRuns = (ev.warnings ?? []).some((x) => /^the owner state was reset/.test(x) && /Before the reset, \d+ range\(s\) of decision entries without the ledger marker wait/.test(x));
  out({ unmarkedWarned: Boolean(w), warning: w, resetNamesRuns, warnings: (ev.warnings ?? []).map((x) => x.slice(0, 200)), runs: v?.runs ?? [], allRuns: v?.allRuns ?? [], recs: (v?.recs ?? []).map((r) => r.head), counts: v ? v.counts : true, markFirst: v?.markFirst ?? null, ap: O.flagOn(ev.accepted?.limits, 'allowlistParties') });
  process.exit(0);
}
if (MODE === 'decide') {
  // decisions of a version (this one, or OLDER_SRC's): a spend recorded and a denial
  const P = await import(SRCURL('policy.js', process.env.OLDER_SRC || SRC));
  const e = P.record({ valueUsd: Number(process.env.USD || 0.5), counterparty: LIST, memo: 'a decision' });
  const d = P.recordEvent('policy_denied', { usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' });
  out({ spend: e?.seq ?? null, denial: d?.seq ?? null });
  process.exit(0);
}
if (MODE === 'marks') {
  const P = await import(SRCURL('policy.js'));
  out({ ...P.ledgerMarkState(), rewound: P.ledgerRewind().rewound });
  process.exit(0);
}
if (MODE === 'era') {
  // the agent (or a test) writes lwSince into the copies outside the state folder
  const A = await import(SRCURL('anchorstore.js'));
  // bound to this ledger by the hash of its entry 1 (review V1 F8)
  const entry1 = JSON.parse(fs.readFileSync(process.env.LEDGER_FILE, 'utf8').split('\n')[0]).hash;
  out({ n: A.writeEraCopies(process.env.LEDGER_FILE, Number(process.env.SINCE), entry1) });
  process.exit(0);
}
if (MODE === 'tgmsg') {
  // the Telegram owner chat's message for the first held change, with the start's view of the older ranges
  const O = await import(SRCURL('ownerstate.js'));
  const T = await import(SRCURL('telegram.js'));
  const ev = O.evaluateOwnerState();
  const h = O.allHeld(ev)[0];
  out({ text: h ? T.ownerChangeMessage(h, ev.olderRecord).text : null });
  process.exit(0);
}
if (MODE === 'ensure') {
  const P = await import(SRCURL('policy.js'));
  out({ r: P.ensureLedgerMarker() });
  process.exit(0);
}
if (MODE === 'fn') {
  const O = await import(SRCURL('ownerstate.js'));
  const P = await import(SRCURL('policy.js'));
  const W = await import(SRCURL('owner.js'));
  const res = {};
  const signer = process.env.SIGNER_FILE ? W.unlockKeyFile(PASS, process.env.SIGNER_FILE) : null;
  const view = () => { const ev = O.evaluateOwnerState(); const recs = ev.records.filter((r) => !r.computedHere); return O.olderAckView(O.fold(recs), { records: recs }); };
  if (process.env.CALL === 'ack') { try { res.r = O.acknowledgeOlderRecord({ signer, ...(process.env.EXPECT && { expect: JSON.parse(process.env.EXPECT) }) }); } catch (e) { res.error = e.message; } }
  if (process.env.CALL === 'view') { const v = view(); res.records = O.olderAckRecords(v); res.runs = O.olderAckRuns(v); res.refusal = O.olderAckRefusal(v, null); }
  if (process.env.CALL === 'write') {
    // a correctly signed format-3 entry for the ranges given (UNMARKED), written directly (the writer's own checks apply)
    const unmarked = JSON.parse(process.env.UNMARKED);
    const key = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
    const at = new Date().toISOString(), ledgerTip = P.ledgerTipNow(), reason = O.olderAckReason([], unmarked);
    const payload = O.olderAckPayload([], key, at, { ledgerTip, by: 'cli', reason, unmarked });
    try { res.seq = P.recordOlderAcknowledgement({ records: [], key, proof: W.proofFor(signer, payload), at, by: 'cli', reason, ledgerTip, unmarked }).seq; } catch (e) { res.error = e.message; }
  }
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-older-marker-'));
const FAKE_TTY = pathToFileURL(path.resolve(path.dirname(SELF), 'fixtures', 'fake-tty.mjs')).href;
const ENTRY = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 1200)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const env = {
    ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_EXECUTION: 'off',
    LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on', ...extra,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return { h, d: path.join(h, '.leeway-mcp'), L: path.join(h, '.leeway-mcp', 'ledger.jsonl'), OS: path.join(h, '.leeway-mcp', 'ledger.owner.jsonl'), env };
}
function child(mode, env, extra = {}) {
  const r = spawnSync(process.execPath, [SELF, mode], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) return { childError: `exit ${r.status}: ${(r.stdout || '').slice(-600)} ${(r.stderr || '').slice(-900)}` };
  return JSON.parse(line.slice(2));
}
const cli = (env, ...args) => spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf8', timeout: 120000, input: '' });
const cliAt = (srcDir, env, ...args) => spawnSync(process.execPath, [path.join(srcDir, 'index.js'), ...args], { env, encoding: 'utf8', timeout: 120000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, ENTRY, ...args], { env, encoding: 'utf8', input, timeout: 120000 });
const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const rawLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const acks = (H) => readLines(H.L).filter((e) => e.kind === 'owner_state_older_acknowledged');
// appends one ledger entry the way anything running as the OS user can: chained to the last line, hashed, no lock
function appendRaw(file, body) {
  const last = readLines(file).at(-1);
  const e = { seq: (last?.seq ?? 0) + 1, ...body, prev: last?.hash ?? '0'.repeat(64) };
  e.hash = crypto.createHash('sha256').update(canonical(e)).digest('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  return e;
}
// a decision an older version writes (no marker), simulated: a spend and a denial
const now = () => new Date().toISOString();
const olderSpend = (H, usd = 0.5) => { const at = now(); return appendRaw(H.L, { at, day: at.slice(0, 10), valueUsd: usd, counterparty: LIST, memo: 'simulated older decision' }); };
const olderDenial = (H) => { const at = now(); return appendRaw(H.L, { at, day: at.slice(0, 10), kind: 'policy_denied', usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' }); };
// the owner state record 1.10 writes (the state without the switch, its `knows`), appended by the agent: no ledger entry
async function noOpOlderRecord(H) {
  const O = await import(SRCURL('ownerstate.js'));
  const f = O.fold(readLines(H.OS));
  const s = JSON.parse(JSON.stringify(f.accepted)); delete s.limits.allowlistParties;
  fs.appendFileSync(H.OS, JSON.stringify({ v: 1, at: now(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s, knows: [...O.LEGACY_KNOWS] }) + '\n');
}
const apRows = (o) => String(o).split('\n').filter((l) => /^\s*[✓!✗]\s+allowlist parties/.test(l));
const warnRow = (o) => apRows(o).find((l) => /^\s*!\s+allowlist parties\s+an older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: decision entries without the ledger marker/.test(l)) ?? null;
const okRow = (o) => apRows(o).find((l) => /^\s*✓\s+allowlist parties\s+\d+ range\(s\) of decision entries without the ledger marker .* acknowledged by the owner on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(ledger entry \d+, owner key [0-9A-F:]+\)\. A later decision of an older version warns again/.test(l)) ?? null;
const doctor = (env) => cli(env, 'doctor').stdout;
const ACK_INPUT = `acknowledge older\n${PASS}\n`;
const range = (r) => (r.from === r.to ? `ledger entry ${r.from}` : `ledger entries ${r.from}–${r.to}`);
const O = await import(SRCURL('ownerstate.js'));

// 1. a pure 1.12 history: decisions of this version, starts, doctor: nothing warns; every entry carries the marker
{
  const H = scratch('pure');
  child('key', H.env);
  const s1 = child('start', H.env);
  const d1 = child('decide', H.env);
  const d2 = child('decide', H.env, { USD: '0.75' });
  const s2 = child('start', H.env);
  const m = child('marks', H.env);
  check('pure 1.12: decisions of this version and later starts never warn (no range waits, the marker\'s era begins at entry 1)', !s1.unmarkedWarned && !s2.unmarkedWarned && Number.isSafeInteger(d1.spend) && Number.isSafeInteger(d2.denial) && m.first === 1 && m.runs.length === 0 && s2.allRuns.length === 0, { s1, s2, m });
  const raw = rawLines(H.L);
  check('pure 1.12: every entry carries `"lw":1` right after its seq', raw.length >= 5 && raw.every((l) => /^\{"seq":\d+,"lw":1,/.test(l)), raw.map((l) => l.slice(0, 40)));
  const d = doctor(H.env);
  check('pure 1.12: doctor shows no older-version row', !warnRow(d) && !okRow(d) && !/older Leeway version/.test(apRows(d).join('\n')), apRows(d).join(' | '));
  const v = cli(H.env, 'ledger', 'verify');
  check('pure 1.12: `ledger verify` passes', v.status === 0, (v.stdout + v.stderr).slice(-300));
}

// 2. V1 (simulated older version): the older start records nothing, its decisions still warn
let v1Home = null;
{
  const H = scratch('v1');
  v1Home = H;
  const k = child('key', H.env);
  child('start', H.env);
  const before = fs.readFileSync(H.OS, 'utf8');
  await noOpOlderRecord(H);
  // the older start finds its own state in force and records nothing; it decides two things
  const sp = olderSpend(H), dn = olderDenial(H);
  fs.writeFileSync(H.OS, before); // the agent removes its record again: the file matches the ledger
  const s = child('start', H.env);
  check('V1: after the agent restored the owner state file, the next start warns about the older decisions and names their ledger entries', s.unmarkedWarned && s.runs.length === 1 && s.runs[0].from === sp.seq && s.runs[0].to === dn.seq && s.runs[0].n === 2 && s.runs[0].spends === 1 && s.recs.length === 0 && s.warning.includes(range(s.runs[0])) && /owner-state acknowledge-older/.test(s.warning) && /\$0\.50/.test(s.warning), s);
  const s2 = child('start', H.env);
  check('V1: it warns at every start until acknowledged', s2.unmarkedWarned && s2.runs.length === 1, s2);
  let d = doctor(H.env);
  check('V1: doctor shows the `!` allowlist parties row naming the entries, its fix naming `owner-state acknowledge-older`', Boolean(warnRow(d)) && warnRow(d).includes(range(s.runs[0])) && /owner-state acknowledge-older/.test(d), apRows(d).join(' | '));
  const nt = cli(H.env, 'owner-state', 'acknowledge-older');
  check('V1: without a terminal the command is refused and writes nothing', nt.status === 1 && /read from a terminal only/.test(nt.stderr) && acks(H).length === 0, nt.stderr.slice(-300));
  const no = ttyCli(H.env, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-older');
  check('V1: the prompt lists the range; a wrong typed confirmation acknowledges nothing', no.status === 1 && /OLDER VERSION: 1 range\(s\) of decision entries without the ledger marker/.test(no.stderr) && no.stderr.includes(`ledger entries ${sp.seq}-${dn.seq}`) && acks(H).length === 0, no.stderr.slice(-600));
  const stale = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: k.file, EXPECT: JSON.stringify({ records: [], runs: [{ from: sp.seq, to: sp.seq, n: 1 }] }) });
  const arr = child('fn', H.env, { CALL: 'ack', SIGNER_FILE: k.file, EXPECT: JSON.stringify([]) });
  check('V1: `expect` of another view (another range, or records only while a range waits) signs nothing', /changed while you were typing/.test(String(stale.error)) && /changed while you were typing/.test(String(arr.error)) && acks(H).length === 0, { stale, arr });
  const yes = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const a = acks(H).at(-1);
  check('V1: the owner acknowledges the range (typed confirmation, owner passphrase); the output names it', yes.status === 0 && /Acknowledged: ledger entry \d+ \(owner_state_older_acknowledged, signed with owner key [0-9A-F:]+\) names 1 range\(s\) of unmarked ledger entries/.test(yes.stdout), `${yes.stdout} | ${yes.stderr.slice(-500)}`);
  check('V1: the entry is format 3: the ranges it names, no records, right after the entry it follows, signed', a && Array.isArray(a.unmarked) && a.unmarked.length === 1 && a.unmarked[0].from === sp.seq && a.unmarked[0].to === dn.seq && a.unmarked[0].n === 2 && a.records.length === 0 && a.ledgerTip?.seq === a.seq - 1 && a.proof?.via === 'owner' && a.lw === 1, a);
  const s3 = child('start', H.env);
  d = doctor(H.env);
  check('V1: then starts are quiet and doctor shows a ✓ row for the range (a later older decision warns again)', !s3.unmarkedWarned && s3.counts === true && s3.allRuns.length === 1 && Boolean(okRow(d)) && !warnRow(d), `${JSON.stringify(s3)} | ${apRows(d).join(' | ')}`);
  const again = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('V1: a second run says it is acknowledged already and writes nothing', again.status === 0 && /Already acknowledged/.test(again.stdout) && acks(H).length === 1, again.stdout + again.stderr.slice(-300));
  // a later older decision: a new range, the old acknowledgement does not cover it (also when copied after it)
  const sp2 = olderSpend(H, 2);
  const { seq: _s, prev: _p, hash: _h, ...copy } = a;
  const c1 = appendRaw(H.L, copy);
  const c2 = appendRaw(H.L, { ...copy, unmarked: [{ from: sp.seq, to: sp2.seq, n: 3 }] });
  const s4 = child('start', H.env);
  check('V1: a later older decision warns again for itself alone; the old acknowledgement copied after it, as is or with a widened range, does not cover it', s4.unmarkedWarned && s4.runs.length === 1 && s4.runs[0].from === sp2.seq && s4.runs[0].to === sp2.seq && s4.allRuns.length === 2 && new RegExp(`ledger entr(y|ies) [0-9, ]*${c2.seq}`).test(s4.warning) && c1.seq < c2.seq, s4);
  const yes2 = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s5 = child('start', H.env);
  check('V1: the owner acknowledges the new range (that one only); quiet again', yes2.status === 0 && acks(H).at(-1).unmarked.length === 1 && acks(H).at(-1).unmarked[0].from === sp2.seq && !s5.unmarkedWarned, `${yes2.stderr.slice(-300)} | ${JSON.stringify(s5)}`);
  const v = cli(H.env, 'ledger', 'verify');
  check('V1: `ledger verify` takes the format-3 entries', v.status === 0, (v.stdout + v.stderr).slice(-300));
}

// 3. what the agent can write
{
  const H = scratch('forge');
  const k = child('key', H.env);
  child('start', H.env);
  const sp = olderSpend(H);
  // marked lines after the older entry (anything running as the OS user can append them, chain hash included)
  for (let i = 0; i < 3; i++) { const at = now(); appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), valueUsd: 0, counterparty: LIST, memo: 'forged marked line' }); }
  const s1 = child('start', H.env);
  check('forge: marked lines appended after an older entry hide nothing (it still warns, for that entry alone)', s1.unmarkedWarned && s1.runs.length === 1 && s1.runs[0].from === sp.seq && s1.runs[0].to === sp.seq, s1);
  // acknowledgement entries the agent writes: unsigned, signed by another key, format 3 stripped to records only
  const other = crypto.generateKeyPairSync('ed25519');
  const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const tip = () => { const l = readLines(H.L).at(-1); return { seq: l.seq, hash: l.hash }; };
  const unmarked = [{ from: sp.seq, to: sp.seq, n: 1 }];
  const reason = O.olderAckReason([], unmarked);
  const mk = (key, priv, extra = {}) => { const at = now(), t = tip(); const p = O.olderAckPayload([], key, at, { ledgerTip: t, by: 'cli', reason, unmarked }); const sig = priv ? crypto.sign(null, Buffer.from(canonical(p)), priv).toString('base64') : 'AAAA'; return appendRaw(H.L, { at, day: at.slice(0, 10), kind: 'owner_state_older_acknowledged', by: 'cli', records: [], unmarked, key, ledgerTip: t, reason, proof: { via: 'owner', sig }, ...extra }); };
  const f1 = mk(k.publicKey, null);
  const f2 = mk(otherB64, other.privateKey);
  const s2 = child('start', H.env);
  check('forge: an unsigned acknowledgement and one signed with another key count for nothing, and are named', s2.unmarkedWarned && s2.runs.length === 1 && new RegExp(`ledger entries ${f1.seq}, ${f2.seq} claim`).test(s2.warning), s2);
  // a correctly signed one, then copies: `unmarked` stripped (as a format-2 entry) and a range rewritten
  const w = child('fn', H.env, { CALL: 'write', SIGNER_FILE: k.file, UNMARKED: JSON.stringify(unmarked) });
  const good = readLines(H.L).find((e) => e.seq === w.seq);
  const lines = rawLines(H.L);
  // rewrite the good entry in a copy of the ledger: without `unmarked` (format 2 over records only) -> must not count
  const H2 = scratch('forge-strip');
  fs.mkdirSync(H2.d, { recursive: true });
  for (const f of fs.readdirSync(H.d)) if (!fs.statSync(path.join(H.d, f)).isDirectory()) fs.copyFileSync(path.join(H.d, f), path.join(H2.d, f));
  fs.writeFileSync(H2.L, lines.slice(0, w.seq - 1).join('\n') + '\n');
  const { seq: _a, prev: _b, hash: _c, unmarked: _u, ...stripped } = good;
  appendRaw(H2.L, stripped);
  const st = child('start', H2.env);
  check('forge: a correctly signed format-3 entry stripped of its ranges (read as format 2) does not count', st.unmarkedWarned && st.runs.length === 1, st);
  const s3 = child('start', H.env);
  check('forge: the correctly signed entry, in place, covers the range', Number.isSafeInteger(w.seq) && !s3.unmarkedWarned && s3.counts === true, { w, s3 });
  const wide = child('fn', H.env, { CALL: 'write', SIGNER_FILE: k.file, UNMARKED: JSON.stringify([{ from: sp.seq, to: readLines(H.L).at(-1).seq + 5, n: 9 }]) });
  check('forge: an acknowledgement naming entries past its own place is refused by the writer', /no well-formed ranges/.test(String(wide.error)), wide);
  // an older entry re-marked in place (the chain re-hashed from it on): a ledger rewrite, which the head checks see
  const H3 = scratch('forge-remark');
  child('key', H3.env); child('start', H3.env);
  const o = olderSpend(H3);
  child('decide', H3.env); // later entries of this version (the head marker and the copies outside the folder follow them)
  const all = readLines(H3.L);
  fs.writeFileSync(H3.L, '');
  for (const e of all) { const { seq: _s, prev: _p, hash: _h, ...b } = e; appendRaw(H3.L, e.seq === o.seq ? { lw: 1, ...b } : b); }
  const m3 = child('marks', H3.env);
  check('forge: an older entry re-marked in place is a ledger rewrite: the run is gone, and the ledger reads as gone backwards', m3.runs.length === 0 && m3.rewound === true, m3);
}

// 4. the switch
{
  const H = scratch('switch-off', { LEEWAY_ALLOWLIST_PARTIES: undefined });
  child('key', H.env);
  const s0 = child('start', H.env);
  olderSpend(H);
  const s1 = child('start', H.env);
  check('switch off: older decisions while the switch was never on do not warn (the run is seen, not reported)', s0.ap === false && !s1.unmarkedWarned && s1.allRuns.length === 0 && child('marks', H.env).runs.length === 1, s1);
  const on = { ...H.env, LEEWAY_ALLOWLIST_PARTIES: 'on' };
  const s2 = child('start', on);
  check('switch off: turned on later (a tightening), the decisions made while it was off still do not warn', s2.ap === true && !s2.unmarkedWarned, s2);
  const sp = olderSpend(H);
  const s3 = child('start', on);
  check('switch on: an older decision after it was turned on warns', s3.unmarkedWarned && s3.runs.length === 1 && s3.runs[0].from === sp.seq, s3);
}

// 5. upgrade: entries written before the ledger's first marked entry never warn (hand-built ledger, then real trees)
{
  const H = scratch('upgrade-sim');
  const a = olderSpend(H), b = olderDenial(H);
  const at = now();
  const m = appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), kind: 'ledger_marked', note: 'test' });
  const c = olderSpend(H);
  const ms = child('marks', H.env);
  check('upgrade (hand-built): unmarked decisions before the first marked entry are not a run; one after it is', a.seq === 1 && b.seq === 2 && ms.first === m.seq && ms.runs.length === 1 && ms.runs[0].from === c.seq, ms);
  const H2 = scratch('ensure');
  olderSpend(H2);
  fs.writeFileSync(path.join(H2.d, 'ledger.head.json'), JSON.stringify({ seq: 1, hash: readLines(H2.L)[0].hash, at: now() }));
  const e1 = child('ensure', H2.env), e2 = child('ensure', H2.env);
  const last = readLines(H2.L).at(-1);
  check('upgrade: on a ledger with entries and none marked, ensureLedgerMarker appends `ledger_marked` once (marked)', e1.r?.written === true && e2.r?.written === false && e2.r.seq === e1.r.seq && last.kind === 'ledger_marked' && last.lw === 1 && readLines(H2.L).length === 2, { e1, e2, last });
}
for (const [label, dir] of Object.entries(OLDER)) {
  if (!dir) { console.log(`- real ${label} tree: skipped (set LEEWAY_TEST_OLDER_${label === '1.10' ? '110' : '191'} to a server folder with src/ and node_modules)`); continue; }
  const osrc = path.join(dir, 'src');
  // the older version first (its own anchor and decisions), then an upgrade
  {
    const H = scratch(`upgrade-${label}`);
    const o1 = child('start', H.env, { OLDER_SRC: osrc });
    const od = child('decide', H.env, { OLDER_SRC: osrc });
    const pre = readLines(H.L);
    const s1 = child('start', H.env);
    const ms = child('marks', H.env);
    check(`upgrade from ${label}: its entries before the first marked entry do not warn after the upgrade`, !o1.error && Number.isSafeInteger(od.spend) && pre.every((e) => e.lw === undefined) && !s1.unmarkedWarned && ms.first > od.denial && ms.runs.length === 0, { o1, od, s1, ms });
    const od2 = child('decide', H.env, { OLDER_SRC: osrc });
    const s2 = child('start', H.env);
    check(`upgrade from ${label}: a decision of ${label} after this version started warns`, s2.unmarkedWarned && s2.runs.length === 1 && s2.runs[0].from === od2.spend && s2.runs[0].to === od2.denial, s2);
  }
  // V1 with the real older version: the older start records nothing (an agent's no-op record), its own decisions warn
  {
    const H = scratch(`v1-${label}`);
    const k = child('key', H.env);
    child('start', H.env);
    const before = fs.readFileSync(H.OS, 'utf8');
    await noOpOlderRecord(H);
    const n1 = readLines(H.OS).length, L1 = readLines(H.L).length;
    const os1 = child('start', H.env, { OLDER_SRC: osrc });
    const n2 = readLines(H.OS).length, L2 = readLines(H.L).length;
    const od = child('decide', H.env, { OLDER_SRC: osrc });
    fs.writeFileSync(H.OS, before);
    const s = child('start', H.env);
    check(`V1 ${label}: its start records nothing; its own decisions (unmarked) make the next start warn`, !os1.error && n1 === n2 && L1 === L2 && readLines(H.L).filter((e) => e.seq >= od.spend).every((e) => e.lw === undefined || e.seq > od.denial) && s.unmarkedWarned && s.runs.length === 1 && s.runs[0].from === od.spend && s.runs[0].to === od.denial, { os1, od, s, n: [n1, n2], L: [L1, L2] });
    const yes = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
    const ov = cliAt(osrc, H.env, 'ledger', 'verify');
    const os2 = child('start', H.env, { OLDER_SRC: osrc });
    check(`V1 ${label}: after the acknowledgement the older version still starts and its \`ledger verify\` passes on the marked ledger`, yes.status === 0 && ov.status === 0 && !os2.error, { yes: yes.stderr.slice(-300), ov: (ov.stdout + ov.stderr).slice(-300), os2 });
    void k;
  }
  // the older firewall proxy (follow: records nothing in the owner state) deciding
  {
    const H = scratch(`follow-${label}`);
    child('key', H.env); child('start', H.env);
    const n0 = readLines(H.OS).length;
    const f = child('start', H.env, { OLDER_SRC: osrc, FOLLOW: '1' });
    const od = child('decide', H.env, { OLDER_SRC: osrc });
    const s = child('start', H.env);
    check(`follow ${label}: the older firewall's follow start records nothing, and its decisions warn`, !f.error && readLines(H.OS).length === n0 && s.unmarkedWarned && s.runs[0]?.from === od.spend, { f, od, s });
  }
}
if (OLDER_111) {
  const osrc = path.join(OLDER_111, 'src');
  const H = scratch('upgrade-111');
  child('key', H.env);
  const o1 = child('start', H.env, { OLDER_SRC: osrc });
  const od = child('decide', H.env, { OLDER_SRC: osrc });
  const n0 = readLines(H.L).length;
  const s1 = child('start', H.env);
  const after = readLines(H.L);
  check('upgrade from 1.11: same settings, so the start records nothing in the owner state; it appends `ledger_marked` (the era) and does not warn', !o1.error && Number.isSafeInteger(od.spend) && after.length === n0 + 1 && after.at(-1).kind === 'ledger_marked' && after.at(-1).lw === 1 && !s1.unmarkedWarned, { o1, od, s1, last: after.at(-1) });
  const od2 = child('decide', H.env, { OLDER_SRC: osrc });
  const s2 = child('start', H.env);
  check('1.11 after 1.12: its decisions carry no marker either and warn (documented: 1.11 enforces the switch but writes no marker; the warning names only published versions)', s2.unmarkedWarned && s2.runs[0]?.from === od2.spend && /Leeway 1\.9\.1 and earlier do not enforce the switch/.test(s2.warning) && !/1\.1[0-3]/.test(s2.warning), s2);
  const ov = cliAt(osrc, H.env, 'ledger', 'verify');
  check('1.11 reads and verifies the marked ledger (`ledger verify`)', ov.status === 0, (ov.stdout + ov.stderr).slice(-300));
} else console.log('- real 1.11 tree: skipped (set LEEWAY_TEST_OLDER_111)');

// 6. more than 32 ranges: one acknowledgement names the oldest 32, a second one the rest
{
  const H = scratch('cap');
  child('key', H.env); child('start', H.env);
  for (let i = 0; i < 33; i++) { olderSpend(H); const at = now(); appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), valueUsd: 0, counterparty: LIST, memo: 'marked' }); }
  const v = child('fn', H.env, { CALL: 'view' });
  const c = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s1 = child('start', H.env);
  check('cap: 33 ranges: the acknowledgement names the oldest 32 and says to run it again; the 33rd still warns', v.runs?.length === 32 && v.refusal == null && c.status === 0 && /names the oldest 32; run the command again for the other 1/.test(c.stderr) && /1 more range\(s\) wait/.test(c.stdout) && acks(H).length === 1 && acks(H)[0].unmarked?.length === 32 && s1.unmarkedWarned && s1.runs.length === 1, { parts: [v.runs?.length, v.refusal, c.status, /names the oldest 32; run the command again for the other 1/.test(c.stderr), /1 more range\(s\) wait/.test(c.stdout), acks(H).length, acks(H)[0]?.unmarked?.length, s1.unmarkedWarned, s1.runs?.length], s1: s1.runs });
  const c2 = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  const s2 = child('start', H.env);
  check('cap: a second acknowledgement names the rest; then nothing warns', c2.status === 0 && acks(H).length === 2 && acks(H)[1].unmarked?.length === 1 && !s2.unmarkedWarned, { out: c2.stdout.slice(-300), err: c2.stderr.slice(-300), s2: s2.runs });
}

// 7. the clearing rules and the switch rule (unmarkedRunsOf, a pure function)
{
  const run = (from, to, at = '2026-12-26T10:00:00.000Z') => ({ from, to, n: to - from + 1, spends: 0, usd: 0, firstAt: at, lastAt: at });
  const h = (head, how, extra = {}) => ({ at: '2026-12-26T09:00:00.000Z', how, head, ap: true, ...extra });
  const Lm = (pairs) => new Map(pairs.map(([head, seq]) => [head, { seq, at: null }]));
  const confirmAp = (head, at) => h(head, 'confirmed (owner key)', { proves: ['limits.allowlistParties'], ...(at && { at }) });
  const f = (hist, mode = 'key') => ({ anchorHead: hist[0].head, history: hist, accepted: { owner: { mode } } });
  const hist = [h('A', 'anchored'), h('B', 'tightened')];
  const keys = (rs) => rs.map((r) => `${r.from}-${r.to}`).join(',');
  check('rules: a run warns while the switch is on', keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3]]))) === '5-6');
  // review V1 F2: a reset clears only once accepted, with the owner key anchored after it confirmed, and only when the anchoring after it
  // names a head the ledger never named before it (Lever: each head's first entry in the whole ledger)
  const Lever = (pairs, ever) => { const m = Lm(pairs); m.ever = Lm(ever); return m; };
  const okReset = { confirmed: true, resetSeen: 8 };
  const Lr = Lever([['A', 10], ['B', 11]], [['A', 10], ['B', 11]]);
  check('rules: an accepted reset (the owner key anchored after it confirmed) that a new anchoring follows clears the runs before it', keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6), run(12, 12)], resets: [8] }, Lr, okReset)) === '12-12');
  check('rules: a reset not accepted yet, or accepted while the owner key is not confirmed (probation, or unconfirmed), clears nothing (F2)', keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [8] }, Lr, { confirmed: true, resetSeen: 0 })) === '5-6' && keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [8] }, Lr, { confirmed: false, resetSeen: 8 })) === '5-6' && keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [8] }, Lr)) === '5-6');
  check('rules: an anchoring after the reset that re-names a head the ledger named before it clears nothing (F2, R2)', keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [8] }, Lever([['A', 10], ['B', 11]], [['A', 1], ['B', 3]]), okReset)) === '5-6');
  check('rules: a reset after the anchoring (forged) clears nothing; without an owner key a reset clears nothing', keys(O.unmarkedRunsOf(f(hist), { runs: [run(5, 6)], resets: [20] }, Lever([['A', 1], ['B', 3]], [['A', 1], ['B', 3]]), { confirmed: true, resetSeen: 20 })) === '5-6' && keys(O.unmarkedRunsOf(f(hist, 'none'), { runs: [run(5, 6)], resets: [8] }, Lr, okReset)) === '5-6');
  // review V1 F1: with an owner key, a confirmation clears nothing; without one, a Telegram confirmation clears the runs that
  // ended before the start that held the change it confirms (its owner_change_held entry)
  const confirmTg = (head, change) => h(head, 'confirmed (Telegram owner chat)', { proves: ['limits.allowlistParties'], change });
  check('rules: with an owner key, a confirmed change that binds the switch clears nothing (F1)', keys(O.unmarkedRunsOf(f([...hist, { ...confirmAp('C'), change: 'C1234' }]), { runs: [run(5, 6), run(12, 12)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 9]]), { held: new Map([['C1234', 7]]) })) === '5-6,12-12');
  check('rules: without an owner key, a Telegram confirmation clears the runs before the entry that held its change, not later ones and not those after the hold', keys(O.unmarkedRunsOf(f([...hist, confirmTg('C', 'C1234')], 'none'), { runs: [run(5, 6), run(8, 8), run(12, 12)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 13]]), { held: new Map([['C1234', 7]]) })) === '8-8,12-12');
  check('rules: a confirmation whose change no held entry names, one that does not bind the switch, or one read as an older version reads it, clears nothing', keys(O.unmarkedRunsOf(f([...hist, confirmTg('C', 'C9999'), h('D', 'confirmed (Telegram owner chat)', { proves: ['limits.dailyLimitUsd'], change: 'C1234' }), h('E', 'confirmed (Telegram owner chat) (read as an older version reads it; kept: limits.allowlistParties)', { proves: ['limits.allowlistParties'], change: 'C1234' })], 'none'), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 9], ['D', 10], ['E', 11]]), { held: new Map([['C1234', 7]]) })) === '5-6');
  check('rules: opt-out: any later record of this version clears; with an owner key a tightening does not', keys(O.unmarkedRunsOf(f([...hist, h('C', 'tightened')], 'opt-out'), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 9]]))) === '' && keys(O.unmarkedRunsOf(f([...hist, h('C', 'tightened')]), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 9]]))) === '5-6');
  check('rules: opt-out on a custom ledger path (no heads in the ledger): a later record counts by its time', keys(O.unmarkedRunsOf(f([...hist, h('C', 'tightened', { at: '2026-12-26T11:00:00.000Z' })], 'opt-out'), { runs: [run(5, 6), run(8, 8, '2026-12-26T12:00:00.000Z')], resets: [] }, new Map())) === '8-8');
  const off = [h('A', 'anchored', { ap: false }), h('B', 'confirmed (owner key)', { ap: false })];
  check('rules: the switch off from before a run until now: no warning; turned on during the run: it warns; turned on only after it: it does not', keys(O.unmarkedRunsOf(f(off), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3]]))) === '' && keys(O.unmarkedRunsOf(f([...off, h('C', 'tightened')]), { runs: [run(5, 8)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 7]]))) === '5-8' && keys(O.unmarkedRunsOf(f([...off, h('C', 'tightened')]), { runs: [run(5, 6)], resets: [] }, Lm([['A', 1], ['B', 3], ['C', 9]]))) === '');
}

// 8. what reaches the ledger: older versions' own fields are untouched; the payload formats stay apart
{
  const p2 = O.olderAckPayload([{ head: 'a'.repeat(64), at: null }], 'K', '2026-12-26T00:00:00.000Z', { ledgerTip: { seq: 1, hash: 'b'.repeat(64) } });
  const p3 = O.olderAckPayload([], 'K', '2026-12-26T00:00:00.000Z', { ledgerTip: { seq: 1, hash: 'b'.repeat(64) }, unmarked: [{ from: 1, to: 1, n: 1 }] });
  check('formats: an acknowledgement without ranges signs format 2 (as 1.11), one with ranges format 3 with the ranges', p2.v === 2 && !('unmarked' in p2) && p3.v === 3 && p3.unmarked.length === 1 && /unmarked ledger range/.test(p3.reason), { p2, p3 });
}

// 9. hands-on review of V1 (F1-F3): what an owner action clears, and the era outside the ledger
{
  // R1 (F1): a change held before an older decision, confirmed after it with the owner key, clears nothing; every place
  // that shows the change lists the ranges waiting
  const H = scratch('rv-r1');
  child('key', H.env); child('start', H.env);
  const loose = { ...H.env, LEEWAY_DAILY_LIMIT_USD: '80' };
  child('start', loose);
  const sp = olderSpend(H);
  const ch = cli(loose, 'owner-key', 'changes');
  const id = (ch.stdout.match(/\b(C[0-9A-F]{4,})\b/) || [])[1];
  const tg = child('tgmsg', loose);
  const cf = ttyCli(loose, `${PASS}\n`, 'owner-key', 'confirm', id);
  const s3 = child('start', loose);
  const doc = cli(loose, 'doctor').stdout;
  check('review R1: `owner-key changes`, `owner-key confirm` and the Telegram message for the held change list the range waiting, and say confirming does not clear it', /OLDER VERSION: 1 range\(s\) of decision entries without the ledger marker wait/.test(ch.stdout) && /Confirming a change does not clear them/.test(ch.stdout) && /Confirming this change does not clear them/.test(cf.stderr) && /Older version:<\/b> 1 range\(s\)/.test(String(tg.text)) && /Confirming this change does not clear them/.test(String(tg.text)), { id, ch: ch.stdout.slice(-400), cf: cf.stderr.slice(-400), tg: String(tg.text).slice(-400) });
  check('review R1: after the confirmation (owner key) the range still warns at start and in doctor', cf.status === 0 && s3.unmarkedWarned && s3.runs[0]?.from === sp.seq && /^\s*! allowlist parties\s+an older Leeway version decided/m.test(doc), { cf: cf.status, s3 });
}
{
  // R2 (F2): a forged owner_state_reset line and an owner_state_anchored line re-naming the existing anchor head
  const H = scratch('rv-r2');
  child('key', H.env); child('start', H.env);
  const sp = olderSpend(H, 3);
  const anchor = readLines(H.L).find((e) => e.kind === 'owner_state_anchored');
  let at = now();
  appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), kind: 'owner_state_reset', by: 'cli', reason: 'owner state reset with leeway-mcp owner-state reset', previousHead: null });
  at = now();
  appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), kind: 'owner_state_anchored', target: anchor.target, reason: 'anchored' });
  const s = child('start', H.env);
  check('review R2: a forged reset plus an anchoring line that re-names the existing anchor head clears nothing; the reset warning names the range', s.unmarkedWarned && s.runs[0]?.from === sp.seq && s.resetNamesRuns, s);
}
{
  // R2b (F2): the real `owner-state reset`, which anything running as the OS user can type, then starts and accept-reset
  const H = scratch('rv-r2b');
  child('key', H.env); child('start', H.env);
  const sp = olderSpend(H, 3);
  const r = ttyCli(H.env, 'reset owner state\n', 'owner-state', 'reset');
  const s1 = child('start', H.env);
  const s2 = child('start', H.env);
  check('review R2b: after `owner-state reset`, the start that anchors anew and the next one still name the older decision, and the reset warning names it', r.status === 0 && s1.unmarkedWarned && s1.resetNamesRuns && s2.unmarkedWarned && s2.runs[0]?.from === sp.seq, { r: r.stdout.slice(0, 200), s1, s2 });
  const ar = ttyCli(H.env, `accept reset\n${PASS}\n`, 'owner-state', 'accept-reset');
  const s3 = child('start', H.env);
  check('review R2b: the accept-reset prompt names it; accepted while the owner key anchored after the reset is unconfirmed, it still warns', ar.status === 0 && /Before the reset, 1 range\(s\) of decision entries without the ledger marker wait/.test(ar.stderr) && s3.unmarkedWarned && s3.runs[0]?.from === sp.seq, { ar: ar.stderr.slice(-500) + ar.stdout.slice(-200), s3 });
  // an owner state anchored after a reset with the switch off does not decide for the decisions before it
  const H2 = scratch('rv-r2c');
  child('key', H2.env); child('start', H2.env);
  const sp2 = olderSpend(H2, 3);
  ttyCli(H2.env, 'reset owner state\n', 'owner-state', 'reset');
  const off = { ...H2.env, LEEWAY_ALLOWLIST_PARTIES: undefined };
  delete off.LEEWAY_ALLOWLIST_PARTIES;
  child('start', off);
  const s4 = child('start', off);
  check('review R2b: an owner state anchored after the reset with the switch off still names the older decision before the reset (the state in force then is unknown)', s4.ap === false && s4.unmarkedWarned && s4.runs[0]?.from === sp2.seq, s4);
}
{
  // F3: the era is recorded outside the ledger too (lwSince), and the reader uses the lowest value it finds
  const H = scratch('rv-era');
  const a = olderSpend(H), b = olderDenial(H);
  const at = now();
  appendRaw(H.L, { lw: 1, at, day: at.slice(0, 10), kind: 'ledger_marked', note: 'test' });
  const c = olderSpend(H);
  const m1 = child('marks', H.env);
  const e = child('era', H.env, { LEDGER_FILE: H.L, SINCE: '0' });
  const m2 = child('marks', H.env);
  check('review F3: lwSince in the copies outside the state folder starts the era there: unmarked decisions after it count even before the first marked entry', m1.runs.map((r) => `${r.from}-${r.to}`).join(',') === `${c.seq}-${c.seq}` && e.n === 2 && m2.since === 0 && m2.runs.map((r) => `${r.from}-${r.to}`).join(',') === `${a.seq}-${b.seq},${c.seq}-${c.seq}`, { m1: m1.runs, m2 });
}
{
  // R3b (F3): an unended last line at the first start of this version after an upgrade (real older tree). The start leaves
  // it as 1.11 does (no marker entry then), but records the era (lwSince) in ledger.head.json and both copies outside the
  // state folder, at the tip: whatever an older version decides after it counts, whether that line stays or is cut off
  const r3 = OLDER_111 ?? OLDER['1.10'] ?? OLDER['1.9.1'];
  if (r3) {
    const osrc = path.join(r3, 'src');
    const copiesOf = (H) => ['AppData/Local/leeway-mcp', 'AppData/Roaming/leeway-mcp'].flatMap((d) => { try { return fs.readdirSync(path.join(H.h, d)).filter((f) => /^anchor-/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(H.h, d, f), 'utf8'))); } catch { return []; } });
    const headOf = (H) => { try { return JSON.parse(fs.readFileSync(path.join(H.d, 'ledger.head.json'), 'utf8')); } catch { return null; } };
    const upgraded = (name) => {
      const H = scratch(name);
      child('key', H.env); child('start', H.env, { OLDER_SRC: osrc }); child('decide', H.env, { OLDER_SRC: osrc });
      const n0 = rawLines(H.L).length;
      fs.appendFileSync(H.L, '{"seq":');
      const before = fs.readFileSync(H.L, 'utf8');
      const s1 = child('start', H.env);
      return { H, n0, before, s1, after: fs.readFileSync(H.L, 'utf8'), m1: child('marks', H.env) };
    };
    // (1) the line is left; an older version decides (its append ends that line, as 1.11's does: the chain fails there)
    {
      const { H, n0, before, s1, after, m1 } = upgraded('rv-r3b-left');
      const head = headOf(H), copies = copiesOf(H);
      check('review R3b: a start that meets an unended last line leaves it as 1.11 does (no marker entry, no break, no warning) and records lwSince at the tip in ledger.head.json and both copies outside the state folder', after === before && !s1.unmarkedWarned && !s1.warnings.some((w) => /unended/.test(w)) && m1.chainOk === true && m1.first == null && m1.since === n0 && head?.lwSince === n0 && copies.length === 2 && copies.every((x) => x.lwSince === n0), { n0, s1: s1.warnings, m1, head, copies: copies.map((x) => x.lwSince) });
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env);
      check('review R3b (1): the line left, an older version decides after it: the start warns and names its decisions', Number.isSafeInteger(d.spend) && s2.unmarkedWarned && s2.runs.some((r) => r.from <= d.spend && d.spend <= r.to), { d, s2 });
    }
    // (2) the line is cut off again (as if never there); an older version decides
    {
      const { H, n0 } = upgraded('rv-r3b-cut');
      const buf = fs.readFileSync(H.L, 'utf8');
      fs.writeFileSync(H.L, buf.slice(0, buf.lastIndexOf('\n') + 1));
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env);
      const m2 = child('marks', H.env);
      check('review R3b (2): the line cut off again, an older version decides: lwSince still starts the era there, and the start warns', rawLines(H.L).length >= n0 + 2 && Number.isSafeInteger(d.spend) && s2.unmarkedWarned && s2.runs[0]?.from === d.spend && m2.chainOk === true && m2.since === n0 && m2.first > d.denial, { n0, lines: rawLines(H.L).length, d, runs: s2.runs, m2 });
    }
    // (3) a crash-torn last line, no older version: nothing warns, the ledger reads as 1.11 reads it, spending goes on
    {
      const { H, before, s1, after, m1 } = upgraded('rv-r3b-torn');
      // `ledger verify` reads the whole file, the torn line included: it says the same as the older version's own
      const v = cli(H.env, 'ledger', 'verify'), vo = cliAt(osrc, H.env, 'ledger', 'verify');
      const s2 = child('start', H.env);
      const own = child('decide', H.env);
      const m2 = child('marks', H.env);
      check('review R3b (3): a crash-torn last line and no older version: no warning, the start writes nothing to the ledger, the ledger as read for decisions is intact, and `ledger verify` says what the older version says', after === before && !s1.unmarkedWarned && !s2.unmarkedWarned && m1.chainOk === true && m1.runs.length === 0 && v.status === vo.status, { s1: s1.warnings, s2: s2.warnings, m1, v: v.status, vo: vo.status });
      check('review R3b (3): as in 1.11, the next append (here a decision of this version) ends the torn line and the spend still counts; the marker adds nothing to it: no unmarked range is named', Number.isSafeInteger(own.spend) && m2.runs.length === 0, { own, m2 });
    }
    // F7 (review round 2): the era also lives in files no older version writes, rewrites or deletes (ledger.era.json in
    // the state folder, era-<id>.json next to each copy outside it); an older version's owner_state_reset after the era
    // start (no marker) ends nothing, clears nothing, and counts as an older decision
    const eraFiles = (H) => [path.join(H.d, 'ledger.era.json'), ...['AppData/Local/leeway-mcp', 'AppData/Roaming/leeway-mcp'].flatMap((d) => { try { return fs.readdirSync(path.join(H.h, d)).filter((x) => /^era-[0-9a-f]{16}\.json$/.test(x)).map((x) => path.join(H.h, d, x)); } catch { return []; } })];
    const eraVals = (H) => eraFiles(H).map((x) => { try { return JSON.parse(fs.readFileSync(x, 'utf8')).lwSince ?? null; } catch { return 'unreadable'; } });
    const eraSnap = (H) => eraFiles(H).map((x) => `${x}\n${fs.readFileSync(x, 'utf8')}`).join('\n');
    const cutTail = (H) => { const b = fs.readFileSync(H.L, 'utf8'); fs.writeFileSync(H.L, b.slice(0, b.lastIndexOf('\n') + 1)); };
    const ttyAt = (src, env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, path.join(src, 'index.js'), ...args], { env, encoding: 'utf8', input, timeout: 120000 });
    const lwSinceAll = (H) => [headOf(H)?.lwSince ?? null, ...copiesOf(H).map((x) => x.lwSince ?? null)];
    {
      const { H, n0 } = upgraded('rv-f7-files');
      const v = eraVals(H);
      check('review F7: the start on the unended line also writes the era to ledger.era.json and to an era file next to each copy outside the state folder', v.length === 3 && v.every((x) => x === n0), { n0, v });
    }
    const r3c = [['1.11', OLDER_111], ['1.10', OLDER['1.10']], ['1.9.1', OLDER['1.9.1']]].filter(([, t]) => t);
    for (const [label, tree] of r3c) {
      const src = path.join(tree, 'src');
      const { H, n0 } = upgraded(`rv-r3c-${label}`);
      cutTail(H);
      const snap = eraSnap(H);
      const r = ttyAt(src, H.env, 'reset owner state\n', 'owner-state', 'reset');
      const reset = readLines(H.L).find((e) => e.kind === 'owner_state_reset');
      const lost = lwSinceAll(H);
      const d = child('decide', H.env, { OLDER_SRC: src });
      const same = eraSnap(H) === snap;
      const s2 = child('start', H.env);
      const m2 = child('marks', H.env);
      const run = s2.runs[0];
      check(`review R3c (${label}): its \`owner-state reset\` in the partial-line window drops lwSince from ledger.head.json and both copies, and leaves the era files as they were`, r.status === 0 && reset && reset.lw === undefined && lost.every((x) => x == null) && same, { rc: r.status, err: (r.stderr || '').slice(-300), reset, lost, same });
      check(`review R3c (${label}): the era files still start the era: the next start warns, and the range names the older reset itself and the decisions after it (the reset ends nothing and clears nothing)`, s2.unmarkedWarned && s2.runs.length === 1 && run?.from === reset?.seq && run?.to === d.denial && m2.since === n0 && !m2.resets.includes(reset?.seq) && m2.first > d.denial, { n0, reset: reset?.seq, d, runs: s2.runs, m2 });
    }
    if (!r3c.length) console.log('- review R3c: skipped (set LEEWAY_TEST_OLDER_111, _110 or _191)');
    {
      // the era files gone together with every lwSince copy: the documented copy-tampering limit (silent)
      const { H } = upgraded('rv-f7-all-gone');
      cutTail(H);
      for (const x of eraFiles(H)) fs.rmSync(x);
      const hd = path.join(H.d, 'ledger.head.json'), hj = JSON.parse(fs.readFileSync(hd, 'utf8')); delete hj.lwSince; fs.writeFileSync(hd, JSON.stringify(hj));
      for (const dir of ['AppData/Local/leeway-mcp', 'AppData/Roaming/leeway-mcp']) for (const x of fs.readdirSync(path.join(H.h, dir)).filter((n) => /^anchor-/.test(n))) { const p = path.join(H.h, dir, x), j = JSON.parse(fs.readFileSync(p, 'utf8')); delete j.lwSince; fs.writeFileSync(p, JSON.stringify(j)); }
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env);
      check('review F7: the era files deleted together with lwSince in ledger.head.json and both copies (files outside the state folder rewritten too): silent, the documented copy-tampering limit', Number.isSafeInteger(d.spend) && !s2.unmarkedWarned, { d, s2: s2.warnings });
    }
    {
      // lwSince gone from ledger.head.json and both copies, the era files kept: the era files still start the era
      const { H } = upgraded('rv-f7-files-only');
      cutTail(H);
      const hd = path.join(H.d, 'ledger.head.json'), hj = JSON.parse(fs.readFileSync(hd, 'utf8')); delete hj.lwSince; fs.writeFileSync(hd, JSON.stringify(hj));
      for (const dir of ['AppData/Local/leeway-mcp', 'AppData/Roaming/leeway-mcp']) for (const x of fs.readdirSync(path.join(H.h, dir)).filter((n) => /^anchor-/.test(n))) { const p = path.join(H.h, dir, x), j = JSON.parse(fs.readFileSync(p, 'utf8')); delete j.lwSince; fs.writeFileSync(p, JSON.stringify(j)); }
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env);
      check('review F7: lwSince gone from ledger.head.json and both copies, the era files kept: the start still warns', s2.unmarkedWarned && s2.runs[0]?.from === d.spend, { d, runs: s2.runs });
    }
    {
      // no false warnings: an older version's reset BEFORE the upgrade (before the era) counts as before; 1.12 decides after
      const H = scratch('rv-f7-pre-reset');
      child('key', H.env); child('start', H.env, { OLDER_SRC: osrc }); child('decide', H.env, { OLDER_SRC: osrc });
      const r = ttyAt(osrc, H.env, 'reset owner state\n', 'owner-state', 'reset');
      child('start', H.env, { OLDER_SRC: osrc }); child('decide', H.env, { OLDER_SRC: osrc });
      const s1 = child('start', H.env), own = child('decide', H.env), s2 = child('start', H.env), m = child('marks', H.env);
      check('review F7: no false warning on an upgrade after an older version\'s own reset (before the era), with this version deciding after it', r.status === 0 && Number.isSafeInteger(own.spend) && !s1.unmarkedWarned && !s2.unmarkedWarned && m.runs.length === 0, { rc: r.status, s1: s1.warnings, s2: s2.warnings, m });
    }
    {
      // no false warnings: this version's own reset on a pure 1.12 ledger (its reset entry carries the marker)
      const H = scratch('rv-f7-own-reset');
      child('key', H.env); child('start', H.env); child('decide', H.env);
      const r = ttyCli(H.env, 'reset owner state\n', 'owner-state', 'reset');
      const s1 = child('start', H.env), own = child('decide', H.env), s2 = child('start', H.env), m = child('marks', H.env);
      const reset = readLines(H.L).find((e) => e.kind === 'owner_state_reset');
      check('review F7: no false warning on a pure 1.12 ledger with its own `owner-state reset` (marked) and decisions before and after it; the era files hold 0', r.status === 0 && reset?.lw === 1 && Number.isSafeInteger(own.spend) && !s1.unmarkedWarned && !s2.unmarkedWarned && m.runs.length === 0 && m.resets.includes(reset.seq) && eraVals(H).length === 3 && eraVals(H).every((x) => x === 0), { rc: r.status, reset, s1: s1.warnings, s2: s2.warnings, m, era: eraVals(H) });
    }
    {
      // F8 (review round 3): the owner deletes the state folder (the files outside it stay), runs 1.11 on the new ledger,
      // then upgrades: the era records of the old ledger are bound to its entry 1, so they are not used; quiet, and the
      // new ledger's era starts at the upgrade
      const H = scratch('rv-f8-stale');
      child('key', H.env); child('start', H.env); child('decide', H.env); child('start', H.env);
      const old = eraVals(H);
      fs.rmSync(H.d, { recursive: true, force: true });
      child('key', H.env); child('start', H.env, { OLDER_SRC: osrc });
      for (let i = 0; i < 3; i++) child('decide', H.env, { OLDER_SRC: osrc });
      const n0 = readLines(H.L).length;
      const s1 = child('start', H.env);
      const now1 = eraVals(H);
      check('review F8: a state folder deleted and started over with 1.11, then 1.12: the old ledger\'s era records (outside the state folder) are not used: no warning, and the era records are written anew for this ledger at the upgrade', old.length === 3 && old.every((x) => x === 0) && !s1.unmarkedWarned && now1.length === 3 && now1.every((x) => x === n0), { old, n0, s1: s1.warnings, now1 });
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env);
      check('review F8: after that, a 1.11 decision warns as usual', s2.unmarkedWarned && s2.runs[0]?.from === d.spend, { d, runs: s2.runs });
    }
    {
      // an era record bound to another ledger is not used: it hides nothing (here: a high value in ledger.era.json, the
      // outside era files keep the real one), and an older reset then still leaves the era to the outside era files
      const { H, n0 } = upgraded('rv-f8-mismatch');
      cutTail(H);
      const ef = path.join(H.d, 'ledger.era.json');
      fs.writeFileSync(ef, JSON.stringify({ v: 1, lwSince: 999, entry1: 'f'.repeat(64) }));
      const r = ttyAt(osrc, H.env, 'reset owner state\n', 'owner-state', 'reset');
      const d = child('decide', H.env, { OLDER_SRC: osrc });
      const s2 = child('start', H.env), m2 = child('marks', H.env);
      check('review F8: an era file bound to another ledger is not used and hides nothing: after an older reset the start still warns from the era the other era files hold', r.status === 0 && s2.unmarkedWarned && m2.since === n0 && s2.runs.at(-1)?.to === d.denial, { rc: r.status, n0, m2: { since: m2.since, first: m2.first }, runs: s2.runs });
    }
    // no older version writes, rewrites or deletes the era files: its starts (owner-state anchor writes), decisions and
    // `owner-state reset`, for every older tree given (1.5.2 and 1.5.3 too)
    for (const [label, tree] of [['1.11', OLDER_111], ['1.10', OLDER['1.10']], ['1.9.1', OLDER['1.9.1']], ['1.5.3', OLDER_15['1.5.3']], ['1.5.2', OLDER_15['1.5.2']]].filter(([, t]) => t)) {
      const src = path.join(tree, 'src');
      const H = scratch(`rv-f7-untouched-${label}`);
      child('key', H.env); child('start', H.env); child('decide', H.env); child('start', H.env);
      const snap = eraSnap(H);
      child('start', H.env, { OLDER_SRC: src }); child('decide', H.env, { OLDER_SRC: src });
      const r = ttyAt(src, H.env, 'reset owner state\n', 'owner-state', 'reset');
      child('start', H.env, { OLDER_SRC: src }); child('decide', H.env, { OLDER_SRC: src });
      const reset = readLines(H.L).find((e) => e.kind === 'owner_state_reset');
      check(`review F7: ${label} (starts, decisions, its \`owner-state reset\`) leaves ledger.era.json and both era files outside the state folder byte-identical`, eraFiles(H).length === 3 && r.status === 0 && reset && eraSnap(H) === snap, { n: eraFiles(H).length, rc: r.status, err: (r.stderr || '').slice(-300), reset: Boolean(reset) });
    }
  } else console.log('- review R3b: skipped (set LEEWAY_TEST_OLDER_111, _110 or _191)');
}
void v1Home;

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log(`${failed} older-marker check(s) failed`); process.exit(1); }
console.log('all older-marker checks passed');
