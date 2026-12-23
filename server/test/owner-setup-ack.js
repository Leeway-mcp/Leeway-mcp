// The owner's acknowledgement of an exempt anchoring (release 1.9.0, `leeway-mcp owner-state acknowledge-setup`). A new
// keyed install that follows the documented order (`owner-key init`, `upstream add` / `agents add`, first start) anchors
// on a ledger of setup records only, and doctor keeps a `! owner state` row for it (hands-on review 1.9.0c, P3), because a
// ledger cut back to such records looks the same. The owner acknowledges that one anchoring with a signature of the owner
// key in force; doctor then shows a ✓ row. Checked here:
//   - the `!` row names the command; the command is refused without a terminal and asks for a typed confirmation;
//   - an acknowledgement entry that is unsigned, badly signed, signed with another key or names another anchoring is
//     ignored (the row stays `!` and names it), and one acknowledging an earlier anchoring does not silence a new one
//     (a custom-path ledger cut back and anchored again, and an anchoring entry appended later);
//   - an acknowledgement is bound to its place (format 2, hands-on review 1.9.0d P3-2): entries between the anchoring
//     and it removed and the ledger rechained, or its `reason` rewritten, and it counts for nothing;
//   - with LEEWAY_OWNER_PUBKEY set only the pinned key's acknowledgement counts and doctor shows a ✗ `owner key pin` row
//     while the pin differs from the key in force; on a custom ledger path without the pin an acknowledgement is a `!`
//     row, never ✓ (hands-on review 1.9.0d P3-1: the owner state file's key swapped and an acknowledgement signed with it);
//   - with the owner key on probation the command and the function refuse, and a signed entry counts for nothing;
//   - no MCP tool reaches it (the tool registry and a stdio server's tools/list).
// Offline; every install has its own scratch HOME (under the runner's TEMP).
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { anchorDirs } from '../src/anchorstore.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-setup-ack-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const MOCKUP = path.resolve('test/fixtures/mock-wallet-upstream.mjs');
const PASS = 'correct horse battery staple';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && k !== 'MOCK_UPSTREAM_LOG'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), log: path.join(h, 'upstream-calls.jsonl'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), LEEWAY_UPSTREAMS_FILE: path.join(h, '.leeway-mcp', 'upstreams.json'), MOCK_UPSTREAM_LOG: path.join(h, 'upstream-calls.jsonl'), ...extra } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', MOCK, '--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 90000 });
async function serve(env, { list = false } = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-setup-ack', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    const tools = list ? (await client.listTools()).tools.map((t) => t.name) : null;
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text), tools };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null, tools: null }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// the ledger's own hash (policy.js hashOf): canonical JSON, keys sorted, arrays as JSON.stringify writes them
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
// appends one entry the way anything running as the OS user can: chained to the last line, hashed, no lock, no signature
function appendRaw(file, body) {
  const lines = readLines(file);
  const last = lines.at(-1);
  const e = { seq: (last?.seq ?? 0) + 1, ...body, prev: last?.hash ?? '0'.repeat(64) };
  e.hash = crypto.createHash('sha256').update(canonical(e)).digest('hex');
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  return e;
}
// the owner's signature as owner.js signAsOwner makes it, over the acknowledgement payload (ownerstate.js setupAckPayload,
// format 2: bound to the ledger tip it follows, with `by` and `reason`); `tip` is the ledger's last entry {seq, hash}
const tipOf = (file) => { const l = readLines(file).at(-1); return { seq: l.seq, hash: l.hash }; };
const ackPayload = (x, key, at, tip, reason = 'forged') => ({ t: 'leeway-setup-ack', v: 2, anchoring: { seq: x.seq, hash: x.hash }, setupExempt: { upstream: x.setupExempt.upstream, adopted: x.setupExempt.adopted, agents: x.setupExempt.agents, through: x.setupExempt.through }, key, at, ledgerTip: tip, by: 'cli', reason });
const ackBody = (x, key, at, sig, tip = null, reason = 'forged') => ({ at, day: at.slice(0, 10), kind: 'owner_state_setup_acknowledged', by: 'cli', anchoring: { seq: x.seq, hash: x.hash }, setupExempt: x.setupExempt, key, ...(tip && { ledgerTip: tip }), reason, ...(sig !== undefined && { proof: { via: 'owner', sig } }) });
const signAck = (priv, x, key, at, tip, reason) => crypto.sign(null, Buffer.from(canonical(ackPayload(x, key, at, tip, reason))), priv).toString('base64');
// rebuilds a ledger's hash chain from `entries` (seq 1.., prev, hash): anything running as the OS user can
const rechain = (file, entries) => { let prev = '0'.repeat(64); const out = entries.map((e, i) => { const { hash: _h, ...o } = e; o.seq = i + 1; o.prev = prev; o.hash = crypto.createHash('sha256').update(canonical(o)).digest('hex'); prev = o.hash; return o; }); fs.writeFileSync(file, out.map((e) => `${JSON.stringify(e)}\n`).join('')); return out; };
const ownerFp = (b64) => crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex').toUpperCase().match(/../g).slice(0, 8).join(':');
const ownerRow = (out) => out.split('\n').filter((l) => /owner state/.test(l)).join(' | ');
const heldOnly = /^\s*! owner state\s+anchored .* on a ledger that held only/m;
const ackedRow = /^\s*✓ owner state\s+setup records acknowledged by the owner on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(ledger entry \d+, owner key [0-9A-F:]+\)/m;

{
  // the documented order on the default path: owner key, a signed upstream and an agent, first start
  const H = scratch('setup-first');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const L = path.join(H.d, 'ledger.jsonl');
  const s = script(H.pin, `const W = await import('SRC/owner.js'); const U = await import('SRC/upstreams.js'); const AG = await import('SRC/agents.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    U.addUpstream({ name: 'circle', command: process.execPath, args: [${JSON.stringify(MOCKUP)}, 'circle-agent-stack-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: U.readPreset('circle-agent-stack-mcp').tools }, { signer: key });
    AG.addAgent('bot', { profile: 'payments' }, { signer: key }); console.log(JSON.stringify({ ok: true }));`);
  H.s = await serve(H.pin);
  const anch = readLines(L).find((e) => e.kind === 'owner_state_anchored');
  check('setup: the first start anchors with the exemption recorded, the key confirmed', s.ok === true && JSON.stringify(anch?.setupExempt) === JSON.stringify({ upstream: 1, adopted: 0, agents: 1, through: 2 }) && H.s.budget?.owner?.label === 'confirmed', JSON.stringify({ s, anch, owner: H.s.budget?.owner ?? H.s.err.slice(-300) }).slice(0, 500));
  let d = cli(H.pin, 'doctor');
  check('doctor: the `!` row, and its fix names `owner-state acknowledge-setup` for a new install', heldOnly.test(d.stdout) && /run `leeway-mcp owner-state acknowledge-setup` in your own terminal/.test(d.stdout) && !ackedRow.test(d.stdout), ownerRow(d.stdout));

  // without a terminal: refused before anything is read or written
  const before = readLines(L).length;
  const nt = cli(H.pin, 'owner-state', 'acknowledge-setup');
  check('no terminal: `owner-state acknowledge-setup` is refused (as accept-reset), nothing written', nt.status === 1 && /owner-state acknowledge-setup is read from a terminal only \(stdin is not a TTY\)/.test(nt.stderr) && readLines(L).length === before, nt.stderr.trim().slice(0, 300));

  // forged acknowledgements, appended as anything running as the OS user can: none counts
  const x = { seq: anch.seq, hash: anch.hash, setupExempt: anch.setupExempt };
  const at = new Date().toISOString();
  const unsigned = appendRaw(L, ackBody(x, k.publicKey, at));
  const badSig = appendRaw(L, ackBody(x, k.publicKey, at, crypto.randomBytes(64).toString('base64')));
  const other = crypto.generateKeyPairSync('ed25519');
  const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  let tip = tipOf(L);
  const otherSigned = appendRaw(L, ackBody(x, otherB64, at, signAck(other.privateKey, x, otherB64, at, tip), tip));
  tip = tipOf(L);
  const otherForOwner = appendRaw(L, ackBody(x, k.publicKey, at, signAck(other.privateKey, x, k.publicKey, at, tip), tip));
  d = cli(H.pin, 'doctor');
  check('forged: unsigned, badly signed and another key\'s acknowledgements are ignored: the row stays `!` and names them', heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`Ledger entries ${unsigned.seq}, ${badSig.seq}, ${otherSigned.seq}, ${otherForOwner.seq} claim to acknowledge it but do not count`).test(d.stdout), ownerRow(d.stdout));

  // the function itself, not only the CLI: no signer, another key
  const fn = script(H.pin, `const O = await import('SRC/ownerstate.js'); const out = {};
    try { O.acknowledgeSetupRecords({}); out.none = 'ok'; } catch (e) { out.none = e.message; }
    const c = await import('node:crypto'); try { O.acknowledgeSetupRecords({ signer: c.generateKeyPairSync('ed25519').privateKey }); out.other = 'ok'; } catch (e) { out.other = e.message; }
    console.log(JSON.stringify(out));`);
  check('function: acknowledgeSetupRecords without the owner key, or with another key, is refused', /needs the owner key \(its passphrase\)/.test(String(fn.none)) && /is not the owner key in force/.test(String(fn.other)), JSON.stringify(fn).slice(0, 400));

  // the terminal flow: the records shown, a typed confirmation, then the passphrase
  const no = ttyCli(H.pin, 'yes\n', 'owner-state', 'acknowledge-setup');
  check('terminal: a wrong typed confirmation acknowledges nothing', no.status === 1 && /not acknowledged: nothing was changed/.test(no.stderr) && !readLines(L).some((e) => e.kind === 'owner_state_setup_acknowledged' && e.reason !== 'forged'), no.stderr.trim().split('\n').at(-1));
  const wrong = ttyCli(H.pin, 'acknowledge setup\nnot the passphrase\n', 'owner-state', 'acknowledge-setup');
  check('terminal: a wrong passphrase acknowledges nothing', wrong.status === 1 && /wrong passphrase/.test(wrong.stderr), wrong.stderr.trim().split('\n').at(-1));
  const ok = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  globalThis.transcript = `${ok.stderr}${ok.stdout}`;
  const ack = readLines(L).filter((e) => e.kind === 'owner_state_setup_acknowledged').at(-1);
  check('terminal: the command lists the exempted entries (range, counts, each record) before it asks', ok.status === 0 && /on a ledger that held only setup records, entries 1 to 2: 1 upstream record\(s\) signed with your owner key, 1 agent setup record\(s\)/.test(ok.stderr) && /^\s+1 .* set upstream circle \(version 1\), signed with the owner key [0-9A-F:]+/m.test(ok.stderr) && /^\s+2 .* agent added bot/m.test(ok.stderr), ok.stderr.slice(0, 900));
  check('terminal: the ledger records the signed acknowledgement naming the anchoring entry', ack && ack.reason !== 'forged' && ack.anchoring?.seq === anch.seq && ack.anchoring?.hash === anch.hash && ack.key === k.publicKey && ack.proof?.via === 'owner' && /Acknowledged: ledger entry \d+ \(owner_state_setup_acknowledged/.test(ok.stdout), JSON.stringify({ ack, out: ok.stdout.slice(0, 300) }).slice(0, 600));
  d = cli(H.pin, 'doctor');
  check('doctor: the row is now ✓ "setup records acknowledged by the owner on <date>", no `!` row for the anchoring', ackedRow.test(d.stdout) && !heldOnly.test(d.stdout), ownerRow(d.stdout));
  const again = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  check('terminal: a second run says it is acknowledged already and writes nothing', again.status === 0 && /Already acknowledged: ledger entry \d+/.test(again.stdout) && readLines(L).filter((e) => e.kind === 'owner_state_setup_acknowledged').length === 5, again.stdout.trim());
  const s2 = await serve(H.pin);
  check('the next start still starts confirmed (the acknowledgement changes no owner setting)', s2.budget?.owner?.label === 'confirmed' && s2.budget?.owner?.probation !== true, JSON.stringify(s2.budget?.owner ?? s2.err.slice(-300)).slice(0, 300));

  // an owner key rotation, confirmed with the old key: the acknowledgement was signed with the key replaced, so it is
  // shown as such and does not count; the owner acknowledges again with the key in force
  const NEWPASS = 'the owners new passphrase';
  const newFile = path.join(H.h, 'owner-key-new.json');
  const rot = ttyCli(H.pin, `${NEWPASS}\n${NEWPASS}\n`, 'owner-key', 'init', '--rotate', '--out', newFile);
  const newPub = (/LEEWAY_OWNER_PUBKEY=(\S+)/.exec(`${rot.stdout}${rot.stderr}`) ?? [])[1];
  H.cur = { ...H.pin, LEEWAY_OWNER_PUBKEY: newPub, LEEWAY_OWNER_KEY_FILE: newFile };
  const held = await serve(H.cur);
  const cid = (/owner change (C[0-9A-F]{16}) HELD/.exec(held.err) ?? [])[1];
  const cf = ttyCli(H.cur, `${PASS}\n`, 'owner-key', 'confirm', cid ?? 'none', '--key-file', path.join(H.d, 'owner-key.json'));
  const s3 = await serve(H.cur);
  d = cli(H.cur, 'doctor');
  check('rotation: after a confirmed owner key rotation the acknowledgement (old key) does not count: `!` row naming it as an earlier key\'s, fix: run it again', Boolean(newPub) && Boolean(cid) && cf.status === 0 && s3.budget?.owner?.key_fingerprint !== H.s.budget?.owner?.key_fingerprint && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`Ledger entry ${ack.seq} \\(owner key [0-9A-F:]+\\) acknowledged it with an earlier owner key of this owner state`).test(d.stdout) && /run `leeway-mcp owner-state acknowledge-setup` again in your own terminal: it signs with the owner key in force/.test(d.stdout), `${cid} ${cf.stderr.slice(-200)} | ${ownerRow(d.stdout)}`);
  const re = ttyCli(H.cur, `acknowledge setup\n${NEWPASS}\n`, 'owner-state', 'acknowledge-setup');
  d = cli(H.cur, 'doctor');
  check('rotation: acknowledged again with the key in force: doctor ✓', re.status === 0 && ackedRow.test(d.stdout) && !heldOnly.test(d.stdout), `${re.stderr.split('\n').at(-2)} | ${ownerRow(d.stdout)}`);
  H.pin = H.cur;

  // a later exempt anchoring entry (anything running as the OS user can append one): the acknowledgement names the
  // earlier one, so it does not silence it, and neither does a copy of it appended after the new entry
  const fake = script(H.pin, `const P = await import('SRC/policy.js'); const e = P.recordEvent('owner_state_anchored', { setupExempt: { upstream: 1, adopted: 0, agents: 1, through: 2 }, reason: 'anchored again' }); console.log(JSON.stringify({ seq: e?.seq ?? null }));`);
  const { seq: _s, prev: _p, hash: _h, ...copy } = ack;
  appendRaw(L, copy);
  d = cli(H.pin, 'doctor');
  check('stale: an acknowledgement of an earlier anchoring (and a copy of it) does not silence a new anchoring entry', Number.isSafeInteger(fake.seq) && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`\\(ledger entry ${fake.seq}\\)`).test(d.stdout) && /claims to acknowledge it but does not count/.test(d.stdout), ownerRow(d.stdout));
}
{
  // a custom ledger path: acknowledged, then the ledger cut back to its setup record and the owner state deleted (no
  // copies outside the state folder there), anchored again: the old acknowledgement, put back, names the old anchoring
  const H = scratch('custom-cut-back');
  const dir = path.join(H.h, 'custom');
  const L = path.join(dir, 'ledger.jsonl');
  H.env.LEEWAY_LEDGER_LOG = L;
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); console.log('{}');`);
  H.s = await serve(H.pin);
  const ok = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  let d = cli(H.pin, 'doctor');
  check('custom path: acknowledged with the owner key, doctor ✓', ok.status === 0 && ackedRow.test(d.stdout) && !heldOnly.test(d.stdout), `${ok.stderr.split('\n').at(-2)} | ${ownerRow(d.stdout)}`);
  const lines = readLines(L);
  const oldAnch = lines.find((e) => e.kind === 'owner_state_anchored');
  const oldAck = lines.find((e) => e.kind === 'owner_state_setup_acknowledged');
  // cut back: the first line only, its head marker rewritten to it, every other file next to it deleted
  fs.writeFileSync(L, `${JSON.stringify(lines[0])}\n`);
  for (const f of fs.readdirSync(dir)) if (f !== 'ledger.jsonl') fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'ledger.head.json'), JSON.stringify({ seq: 1, hash: lines[0].hash, at: lines[0].at }));
  // and the owner state copies kept outside the state folder (anchorstore.js), as drv/s10 deleted them
  for (const a of anchorDirs(H.h)) fs.rmSync(a, { recursive: true, force: true });
  const s2 = await serve(H.pin);
  const newAnch = readLines(L).find((e) => e.kind === 'owner_state_anchored');
  check('custom path, cut back: the next start anchors again on setup records only (a new anchoring entry)', newAnch && newAnch.setupExempt && newAnch.hash !== oldAnch.hash && /NOTE: the owner state was anchored on a ledger that holds only 1 agent setup record/.test(s2.err), JSON.stringify({ newAnch, err: s2.err.slice(-600) }).slice(0, 900));
  const { seq: _s, prev: _p, hash: _h, ...copy } = oldAck;
  appendRaw(L, copy);
  d = cli(H.pin, 'doctor');
  check('custom path, cut back: the old acknowledgement put back does not silence the new anchoring (`!` row)', heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && /claims to acknowledge it but does not count/.test(d.stdout), ownerRow(d.stdout));
  const re = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  d = cli(H.pin, 'doctor');
  check('custom path, cut back: the owner can acknowledge the new anchoring (doctor ✓ again)', re.status === 0 && ackedRow.test(d.stdout) && !heldOnly.test(d.stdout), `${re.stderr.split('\n').at(-2)} | ${ownerRow(d.stdout)}`);
}
{
  // probation: a first start with no key and no Telegram, then a key pinned (adopted, unconfirmed). An exempt anchoring
  // entry appended (as anything can): the command and the function refuse, and an acknowledgement signed with the key in
  // force, written directly, counts for nothing
  const H = scratch('probation');
  await serve(H.env);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  const L = path.join(H.d, 'ledger.jsonl');
  const r = script(H.pin, `const P = await import('SRC/policy.js'); const e = P.recordEvent('owner_state_anchored', { setupExempt: { upstream: 0, adopted: 0, agents: 1, through: 1 }, reason: 'appended' }); console.log(JSON.stringify({ seq: e?.seq ?? null }));`);
  let d = cli(H.pin, 'doctor');
  check('probation: the key is on probation and doctor shows the `!` row, its fix saying the key cannot acknowledge it', H.s.budget?.owner?.probation === true && Number.isSafeInteger(r.seq) && heldOnly.test(d.stdout) && /the owner key in force is on probation, so it cannot acknowledge these records/.test(d.stdout), `${JSON.stringify(H.s.budget?.owner?.probation)} | ${ownerRow(d.stdout)}`);
  const c = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  check('probation: `owner-state acknowledge-setup` is refused before the passphrase, nothing written', c.status === 1 && /acknowledge-setup refused: the owner key is unconfirmed \(1\.9\.0 probation/.test(c.stderr) && !/Owner passphrase/.test(c.stderr) && !readLines(L).some((e) => e.kind === 'owner_state_setup_acknowledged'), c.stderr.trim().split('\n').at(-1).slice(0, 300));
  const fn = script(H.pin, `const O = await import('SRC/ownerstate.js'); const W = await import('SRC/owner.js'); const P = await import('SRC/policy.js'); const out = {};
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    try { O.acknowledgeSetupRecords({ signer: key }); out.fn = 'ok'; } catch (e) { out.fn = e.message; }
    const x = O.ledgerAnchorExemption(); const pub = ${JSON.stringify(k.publicKey)}; const at = new Date().toISOString();
    const ledgerTip = P.ledgerTipNow(); const reason = O.setupAckReason(x);
    const payload = O.setupAckPayload(x, pub, at, { ledgerTip, by: 'cli', reason });
    const e = P.recordSetupAcknowledgement({ anchoring: { seq: x.seq, hash: x.hash }, setupExempt: x, key: pub, proof: W.proofFor(key, payload), at, by: 'cli', reason, ledgerTip });
    out.written = e.seq; out.verifies = O.setupAckStatus(O.ledgerAnchorExemption(), { key: pub }).ack?.seq ?? null;
    console.log(JSON.stringify(out));`);
  d = cli(H.pin, 'doctor');
  check('probation: acknowledgeSetupRecords refuses too; a signed entry written directly verifies but counts for nothing while the key is on probation', /acknowledge-setup refused: the owner key is unconfirmed/.test(String(fn.fn)) && fn.verifies === fn.written && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout), `${JSON.stringify(fn).slice(0, 300)} | ${ownerRow(d.stdout)}`);
}
{
  // hands-on review 1.9.0d, P3-2: an acknowledgement is bound to its place in the ledger (format 2: the ledger tip it was
  // signed to follow, and its `by` and `reason`). Entries between the anchoring and the acknowledgement removed and the
  // ledger rechained (the owner state and the anchoring entry kept): the acknowledgement no longer counts; nor does one
  // whose `reason` was rewritten
  const H = scratch('moved');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const L = path.join(H.d, 'ledger.jsonl');
  script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); console.log('{}');`);
  await serve(H.pin);
  const ok = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  const all = readLines(L);
  const anch = all.find((e) => e.kind === 'owner_state_anchored');
  const ack = all.find((e) => e.kind === 'owner_state_setup_acknowledged');
  let d = cli(H.pin, 'doctor');
  check('place: the acknowledgement entry carries the ledger tip it follows (format 2) and doctor shows ✓', ok.status === 0 && ack?.ledgerTip?.seq === ack.seq - 1 && ack.ledgerTip.hash === ack.prev && ack.by === 'cli' && /acknowledged by the owner/.test(ack.reason) && ackedRow.test(d.stdout), JSON.stringify(ack).slice(0, 400));
  // the reason rewritten (the entry rehashed in place): the signature covers it
  const text = fs.readFileSync(L, 'utf8');
  const { hash: _h, ...body } = { ...ack, reason: 'acknowledged by somebody else' };
  const rewritten = { ...body, hash: crypto.createHash('sha256').update(canonical(body)).digest('hex') };
  fs.writeFileSync(L, readLines(L).map((e) => JSON.stringify(e.seq === ack.seq ? rewritten : e)).join('\n') + '\n');
  d = cli(H.pin, 'doctor');
  check('place: an acknowledgement whose `reason` was rewritten does not count (`!` row naming it)', ack.seq === all.length && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`Ledger entry ${ack.seq} claims to acknowledge it but does not count`).test(d.stdout), ownerRow(d.stdout));
  fs.writeFileSync(L, text);
  // the entries between the anchoring and the acknowledgement removed, the ledger rechained, the head marker rewritten and
  // the copies outside the state folder deleted (the owner state file is kept: the anchoring entry is unchanged)
  const between = all.filter((e) => e.seq > anch.seq && e.seq < ack.seq);
  const keep = all.filter((e) => e.seq <= anch.seq || e.seq >= ack.seq);
  const re = rechain(L, keep);
  fs.writeFileSync(path.join(H.d, 'ledger.head.json'), JSON.stringify({ seq: re.at(-1).seq, hash: re.at(-1).hash, at: re.at(-1).at }));
  for (const a of anchorDirs(H.h)) fs.rmSync(a, { recursive: true, force: true });
  d = cli(H.pin, 'doctor');
  const moved = re.find((e) => e.kind === 'owner_state_setup_acknowledged');
  check('place: entries between the anchoring and the acknowledgement removed and the ledger rechained: it does not count (`!` row: no longer where it was signed)', between.length > 0 && re[anch.seq - 1].hash === anch.hash && moved.seq < ack.seq && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`Ledger entry ${moved.seq} \\(signed to follow entry ${ack.seq - 1}\\) acknowledges it with the owner key in force but is no longer where it was signed`).test(d.stdout), `${between.length} ${ownerRow(d.stdout)}`);
}
{
  // hands-on review 1.9.0d, P3-1: a custom ledger path WITH the LEEWAY_OWNER_PUBKEY pin. Something running as the OS user
  // puts its own key in the owner state file (nothing checks it against the ledger there) and appends an acknowledgement
  // signed with it, placed right: doctor shows a ✗ `owner key pin` row (pin ≠ key in force, before and after any
  // acknowledgement) and the acknowledgement does not count; the command refuses while the pin differs
  const H = scratch('custom-pin');
  const dir = path.join(H.h, 'custom');
  const L = path.join(dir, 'ledger.jsonl');
  H.env.LEEWAY_LEDGER_LOG = L;
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); console.log('{}');`);
  await serve(H.pin);
  const OF = path.join(dir, 'ledger.owner.jsonl');
  const other = crypto.generateKeyPairSync('ed25519');
  const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const rec = JSON.parse(fs.readFileSync(OF, 'utf8').trim().split('\n')[0]);
  rec.state.owner.key = otherB64;
  const { hash: _h, ...rest } = rec; rec.hash = crypto.createHash('sha256').update(canonical(rest)).digest('hex');
  fs.writeFileSync(OF, `${JSON.stringify(rec)}\n`);
  const pinRow = /^\s*✗ owner key pin\s+LEEWAY_OWNER_PUBKEY pins owner key [0-9A-F:]+, but the owner key in force \(the owner state, .*\) is [0-9A-F:]+: on this custom ledger path/m;
  let d = cli(H.pin, 'doctor');
  check('custom path + pin, owner state key swapped: doctor shows the ✗ `owner key pin` row before any acknowledgement', pinRow.test(d.stdout) && d.stdout.includes(ownerFp(otherB64)) && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout), d.stdout.split('\n').filter((l) => /owner key pin|owner state/.test(l)).join(' | '));
  const anch = readLines(L).find((e) => e.kind === 'owner_state_anchored');
  const x = { seq: anch.seq, hash: anch.hash, setupExempt: anch.setupExempt };
  const at = new Date().toISOString(); const tip = tipOf(L); const reason = `setup records of the anchoring at ledger entry ${anch.seq} acknowledged by the owner`;
  const forged = appendRaw(L, ackBody(x, otherB64, at, signAck(other.privateKey, x, otherB64, at, tip, reason), tip, reason));
  d = cli(H.pin, 'doctor');
  check('custom path + pin: an acknowledgement signed with the swapped-in key does not count: ✗ pin row stays, `!` row says only the pinned key counts', forged.seq === tip.seq + 1 && pinRow.test(d.stdout) && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && new RegExp(`only an acknowledgement signed with the pinned key counts \\(ledger entry ${forged.seq}, signed with [0-9A-F:]+, does not\\)`).test(d.stdout), d.stdout.split('\n').filter((l) => /owner key pin|owner state/.test(l)).join(' | '));
  const c = ttyCli(H.pin, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  check('custom path + pin: `owner-state acknowledge-setup` refuses while the pin differs from the key in force', c.status === 1 && /refused: LEEWAY_OWNER_PUBKEY pins owner key [0-9A-F:]+, not the owner key in force/.test(c.stderr) && !/Owner passphrase/.test(c.stderr), c.stderr.trim().split('\n').at(-1).slice(0, 300));
}
{
  // hands-on review 1.9.0d, P3-1: a custom ledger path WITHOUT the pin. The owner's own acknowledgement is a `!` row, never
  // "✓ ... by the owner" (the key in force is whatever the owner state file names); pinning the owner's key turns it ✓.
  // Then the key in the owner state file swapped and an acknowledgement signed with it: without the pin a `!` row naming
  // the swapped-in key, with the pin the ✗ `owner key pin` row and nothing counts
  const H = scratch('custom-nopin');
  const dir = path.join(H.h, 'custom');
  const L = path.join(dir, 'ledger.jsonl');
  H.env.LEEWAY_LEDGER_LOG = L;
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  script(H.env, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); console.log('{}');`);
  await serve(H.env);
  const ok = ttyCli(H.env, `acknowledge setup\n${PASS}\n`, 'owner-state', 'acknowledge-setup');
  const unpinnedRow = /^\s*! owner state\s+setup records acknowledged on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(ledger entry \d+\) with owner key ([0-9A-F:]+), the key the owner state file names: on this custom ledger path that file is not checked against the ledger and LEEWAY_OWNER_PUBKEY is not set, so this does not show that the owner signed it/m;
  let d = cli(H.env, 'doctor');
  check('custom path, no pin: the owner\'s acknowledgement is a `!` row (not "✓ ... by the owner"), the command says so', ok.status === 0 && /custom ledger path and LEEWAY_OWNER_PUBKEY is not set: doctor keeps a `!` row/.test(ok.stderr) && unpinnedRow.test(d.stdout) && (unpinnedRow.exec(d.stdout) ?? [])[1] === ownerFp(k.publicKey) && !ackedRow.test(d.stdout) && !heldOnly.test(d.stdout) && /set LEEWAY_OWNER_PUBKEY to it/.test(d.stdout), ownerRow(d.stdout));
  d = cli(H.pin, 'doctor');
  check('custom path, the owner\'s key pinned: the same acknowledgement is ✓', ackedRow.test(d.stdout) && !unpinnedRow.test(d.stdout) && !/owner key pin/.test(d.stdout), ownerRow(d.stdout));
  const OF = path.join(dir, 'ledger.owner.jsonl');
  const other = crypto.generateKeyPairSync('ed25519');
  const otherB64 = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const rec = JSON.parse(fs.readFileSync(OF, 'utf8').trim().split('\n')[0]);
  rec.state.owner.key = otherB64;
  const { hash: _h, ...rest } = rec; rec.hash = crypto.createHash('sha256').update(canonical(rest)).digest('hex');
  fs.writeFileSync(OF, `${JSON.stringify(rec)}\n`);
  const anch = readLines(L).find((e) => e.kind === 'owner_state_anchored');
  const x = { seq: anch.seq, hash: anch.hash, setupExempt: anch.setupExempt };
  const at = new Date().toISOString(); const tip = tipOf(L); const reason = `setup records of the anchoring at ledger entry ${anch.seq} acknowledged by the owner`;
  appendRaw(L, ackBody(x, otherB64, at, signAck(other.privateKey, x, otherB64, at, tip, reason), tip, reason));
  d = cli(H.env, 'doctor');
  check('custom path, no pin, owner state key swapped and an acknowledgement signed with it: a `!` row naming that key, never ✓', unpinnedRow.test(d.stdout) && (unpinnedRow.exec(d.stdout) ?? [])[1] === ownerFp(otherB64) && !ackedRow.test(d.stdout), ownerRow(d.stdout));
  d = cli(H.pin, 'doctor');
  check('custom path, the same with the owner\'s key pinned: ✗ `owner key pin` row, no acknowledgement counts', /^\s*✗ owner key pin\s+LEEWAY_OWNER_PUBKEY pins owner key/m.test(d.stdout) && heldOnly.test(d.stdout) && !ackedRow.test(d.stdout) && !unpinnedRow.test(d.stdout), d.stdout.split('\n').filter((l) => /owner key pin|owner state/.test(l)).join(' | '));
}
{
  // no MCP tool performs the acknowledgement: nothing outside the CLI and the owner-state module calls it, and a stdio
  // server's tools/list (the full profile) has no such tool
  const files = [];
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else if (/\.(m?js)$/.test(f.name)) files.push(p); } };
  walk(SRC);
  const users = files.filter((f) => /acknowledgeSetupRecords|recordSetupAcknowledgement|owner_state_setup_acknowledged/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f).replaceAll('\\', '/')).sort();
  check('no MCP tool: only index.js (the CLI), ownerstate.js and policy.js name the acknowledgement', JSON.stringify(users) === JSON.stringify(['index.js', 'ownerstate.js', 'policy.js']), JSON.stringify(users));
  const reg = ['tools.js', 'mcpgateway.js'].map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'));
  const names = reg.flatMap((t) => [...t.matchAll(/registerTool\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]));
  check('no MCP tool: the tool registry (tools.js, mcpgateway.js) registers no acknowledgement, setup or owner-state tool', names.length > 30 && !names.some((n) => /ack|acknowledg|setup|owner/.test(n)) && !reg.some((t) => /acknowledge-setup|acknowledgeSetup|setupAck/.test(t)), names.join(','));
  const H = scratch('tools');
  const s = await serve({ ...H.env, LEEWAY_PROFILE: 'full' }, { list: true });
  check('no MCP tool: a stdio server\'s tools/list has none', Array.isArray(s.tools) && s.tools.length > 30 && !s.tools.some((n) => /ack|acknowledg|setup|owner/.test(n)), (s.tools ?? [s.err.slice(-300)]).join(','));
}

if (process.env.SETUP_ACK_TRANSCRIPT) console.log(`\n--- transcript ---\n${globalThis.transcript ?? ''}`);
console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
