// Agent-proof, third part (1.5.3): the follow-ups of the 1.5.2 hands-on re-review (N3 and the remaining gaps).
//   1. Two MCP clients on one state folder, client B without the owner key settings: B's held "owner key removed" gets no
//      one-tap Confirm in Telegram (a crafted press decides nothing; the owner CLI with the anchored key still confirms),
//      one owner alert per identical held change per 24 h (the ledger entries stay), and the alert says how to fix it.
//   2. A custom LEEWAY_LEDGER / LEEWAY_LEDGER_LOG with an owner key and no LEEWAY_OWNER_PUBKEY pin: a start WARNING and a
//      doctor ✗ row with the exact fix.
//   3. The owner key file watch compares the file's content, so a rewrite with its modification time reset is seen.
//   4. The Telegram-anchor acknowledgement check reads the ledger in chunks (ledgerscan.js), across a chunk boundary.
// Offline: the Telegram Bot API is a mock (test/fixtures/tg-mock.mjs) and the bot token is made up. Every run uses its own
// scratch HOME.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agentproof3-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const TOKEN = '123456:TEST-made-up-token-not-a-bot';
const PASS = 'owner passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const mock = path.join(h, 'tg-mock.json');
  const env = { ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off' };
  return { h, d: path.join(h, '.leeway-mcp'), mock, env, tg: { ...env, LEEWAY_TELEGRAM_BOT_TOKEN: TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: mock } };
}
const mockState = (H) => { try { return JSON.parse(fs.readFileSync(H.mock, 'utf8')); } catch { return { down: false, pinned: null, messages: {}, nextId: 100, calls: [] }; } };
const setMock = (H, patch) => fs.writeFileSync(H.mock, JSON.stringify({ ...mockState(H), ...patch }));
const pinnedSeq = (H) => Number(/^LWA1 .*$/m.exec(mockState(H).pinned?.text ?? '')?.[0]?.split(' ')[2] ?? NaN);
const sent = (H) => mockState(H).calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', MOCK, '--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'agent-proof-3', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 1000)); // the owner alerts are sent after the start
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
}
const ledgerLines = (H, file = path.join(H.d, 'ledger.jsonl')) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ownerRecords = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const line = (text, re) => (text.match(re) ?? [''])[0].slice(0, 260);

/* ---------- 1. N3: client B without the owner key settings ---------- */
{
  const H = home('n3');
  fs.mkdirSync(H.d, { recursive: true });
  const keyFile = path.join(H.h, 'keys', 'owner-key.json');
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(keyFile)})));`);
  const A = { ...H.tg, LEEWAY_OWNER_KEY_FILE: keyFile, LEEWAY_OWNER_PUBKEY: k1.publicKey };
  const B = H.tg; // the second client: the same Telegram pair, no owner key settings
  await serve(A);
  const n0 = sent(H).length;
  const sB = await serve(B);
  const held = ledgerLines(H).filter((e) => e.kind === 'owner_change_held');
  const id = held[0]?.target;
  const cards = sent(H).slice(n0).filter((m) => String(m.text).includes(id ?? '-'));
  const card = cards.find((m) => m.reply_markup);
  const buttons = (card?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
  check('setup: client A anchors the owner key and Telegram; client B (no key env) holds "the owner key ... was removed"', Boolean(k1.publicKey) && held.length === 1 && /^C[0-9A-F]{16}$/.test(id ?? '') && /HELD[^\n]*the owner key [^\n]* was removed/.test(sB.err), line(sB.err, /WARNING: owner change[^\n]*/));
  check('N3: the Telegram card for a removed owner key has no Confirm button, only Keep', Boolean(card) && buttons.length === 1 && /^ox:/.test(buttons[0]) && !buttons.some((b) => /^oc:/.test(b)), JSON.stringify(buttons));
  check('N3: the card says how to fix it: give that client the same LEEWAY_OWNER_PUBKEY (the exact value), and that a removal on purpose is `owner-key confirm` in a terminal', card && String(card.text).includes(`LEEWAY_OWNER_PUBKEY=${k1.publicKey}`) && /owner-key confirm C[0-9A-F]{16}<\/code> in your own terminal/.test(card.text) && /no Confirm button/.test(card.text), String(card?.text ?? '').slice(0, 300));
  const alert1 = cards.find((m) => !m.reply_markup && /Leeway · owner settings/.test(m.text));
  check('N3: the owner alert and the start WARNING name the exact fix (LEEWAY_OWNER_PUBKEY=<anchored key>)', Boolean(alert1) && String(alert1.text).includes(`LEEWAY_OWNER_PUBKEY=${k1.publicKey}`) && sB.err.includes(`LEEWAY_OWNER_PUBKEY=${k1.publicKey}`) && /Do not confirm/.test(alert1.text), String(alert1?.text ?? '').slice(0, 240));

  // a Confirm press crafted for the held change (an old message, a forged callback) decides nothing; Keep still works
  const press = script(B, `import { evaluateOwnerState, applyOwnerState, changeTag, decideChange } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState(); applyOwnerState(ev);
    const { handleCallback } = await import('SRC/telegram.js'); const h = ev.held[0];
    const note = handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 4242 } }, from: { username: 'owner' } });
    let direct = null; try { decideChange(h.change, { signer: 'telegram', by: 'telegram:x' }); } catch (e) { direct = e.message; }
    const after = evaluateOwnerState(); console.log(JSON.stringify({ note, direct, keyDowngrade: h.keyDowngrade, mode: after.recorded.accepted.owner.mode, held: after.recordedHeld.length }));`);
  check('N3: a crafted Confirm press for the key removal is refused with the fix; decideChange via Telegram is refused too; the owner key stays anchored', press.keyDowngrade === true && /^Removing the owner key is not confirmed in Telegram/.test(String(press.note)) && String(press.note).includes(k1.publicKey) && /not confirmed in Telegram/.test(String(press.direct)) && press.mode === 'key' && press.held === 1 && !ledgerLines(H).some((e) => e.kind === 'owner_change_confirmed'), JSON.stringify(press).slice(0, 300));

  // A starts (withdraws, one alert), B starts again (held again: a new ledger entry, no new alert), A again (withdrawn, no alert)
  const sA = await serve(A);
  const n1 = sent(H).length;
  check('client A\'s start withdraws it and alerts once ("withdrawn", with the exact LEEWAY_OWNER_PUBKEY)', /withdrawn: this server starts with the anchored settings/.test(sA.err) && sent(H).slice(n0).some((m) => /withdrawn/.test(m.text) && String(m.text).includes(`LEEWAY_OWNER_PUBKEY=${k1.publicKey}`)), line(sA.err, /WARNING: held owner change[^\n]*/));
  const sB2 = await serve(B);
  const sA2 = await serve(A);
  const sB3 = await serve(B);
  const heldAfter = ledgerLines(H).filter((e) => e.kind === 'owner_change_held');
  const later = sent(H).slice(n1);
  check('N3 dedupe: B\'s later starts within 24 h record owner_change_held in the ledger every time and still print the WARNING', heldAfter.length === 3 && heldAfter.every((e) => e.target === id) && [sB2, sB3].every((s) => /WARNING: owner change [^\n]*HELD[^\n]*was removed/.test(s.err)) && /withdrawn/.test(sA2.err), `held entries ${heldAfter.length}`);
  check('N3 dedupe: ... but send no new owner alert, card or withdrawal alert for that change', later.filter((m) => String(m.text).includes(id)).length === 0, later.map((m) => String(m.text).slice(0, 60)).join(' | ').slice(0, 300));
  const recs = ownerRecords(H).filter((r) => r.kind === 'held');
  check('... the held records say which were alerted (alert: false on the muted ones)', recs.length === 3 && recs[0].alert === undefined && recs.slice(1).every((r) => r.alert === false), JSON.stringify(recs.map((r) => r.alert ?? 'alerted')));

  // 25 hours later the same change alerts again; the next 24 h count from that alert (client A's start withdraws the
  // held change in between, as in the two-client case)
  const withdrawA = () => script(A, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); console.log(JSON.stringify({ withdrawn: ev.withdrawn.length }));`);
  withdrawA();
  const later25 = script(B, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true, now: Date.now() + 25 * 3600_000 }); console.log(JSON.stringify({ alerts: ev.newlyHeld.map((r) => r.alert ?? 'alerted') }));`);
  check('N3 dedupe: after 24 h an identical held change alerts again', JSON.stringify(later25.alerts) === '["alerted"]', JSON.stringify(later25));
  withdrawA();
  const fut = script(B, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true, now: Date.now() + 30 * 3600_000 }); console.log(JSON.stringify({ alerts: ev.newlyHeld.map((r) => r.alert ?? 'alerted') }));`);
  check('... and the next 24 h count from that alert: the same change 5 h later is muted again', JSON.stringify(fut.alerts) === '[false]', JSON.stringify(fut));

  // the owner removes the key on purpose: only with the anchored owner key in a terminal
  const ids = script(B, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState(); console.log(JSON.stringify({ ids: ev.recordedHeld.map((h) => h.change) }));`);
  const conf = ttyCli(B, `${PASS}\n`, 'owner-key', 'confirm', id, '--key-file', keyFile);
  check('N3: a removal on purpose is confirmed with `owner-key confirm <id> --key-file <anchored key>` in a terminal', ids.ids?.includes(id) && conf.status === 0 && /confirmed \(signed with the anchored owner key\)/.test(conf.stdout) && ledgerLines(H).some((e) => e.kind === 'owner_change_confirmed' && e.target === id), `${conf.stdout}${conf.stderr}`.trim().split('\n').at(-1).slice(0, 200));
}

/* ---------- 1b. other held changes keep the Confirm button ---------- */
{
  const H = home('n3-limit');
  const r = script({ ...H.tg }, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; evaluateOwnerState({ write: true }); console.log('{}');`);
  const m = script({ ...H.tg, LEEWAY_DAILY_LIMIT_USD: '80' }, `import { evaluateOwnerState, applyOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); applyOwnerState(ev);
    const { ownerChangeMessage } = await import('SRC/telegram.js'); const msg = ownerChangeMessage(ev.held[0]); console.log(JSON.stringify({ buttons: msg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data.split(':')[0]), kd: ev.held[0].keyDowngrade ?? false }));`);
  check('a raised limit (not a key removal) keeps Confirm and Keep in the Telegram card', !r.error && JSON.stringify(m.buttons) === '["oc","ox"]' && m.kd === false, JSON.stringify(m).slice(0, 200));
  // the same change held again after the owner state moved on (confirmed, then tightened back) alerts again: the 24 h
  // dedupe is per change id AND the owner state head it was held at
  const again = script({ ...H.tg, LEEWAY_DAILY_LIMIT_USD: '80' }, `import { evaluateOwnerState, applyOwnerState, changeTag } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState(); applyOwnerState(ev);
    const { handleCallback } = await import('SRC/telegram.js'); const h = ev.held[0];
    const note = handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 4242 } }, from: { username: 'owner' } }); console.log(JSON.stringify({ note, id: h.change }));`);
  script({ ...H.tg }, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; evaluateOwnerState({ write: true }); console.log('{}');`);
  const re = script({ ...H.tg, LEEWAY_DAILY_LIMIT_USD: '80' }, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); console.log(JSON.stringify({ id: ev.newlyHeld[0]?.change, alert: ev.newlyHeld[0]?.alert ?? 'alerted' }));`);
  check('the same change held again after the owner confirmed it and set the limit back (the owner state moved on) alerts again', /^✅ Confirmed/.test(String(again.note)) && re.id === again.id && re.alert === 'alerted', `${String(again.note).slice(0, 60)} · ${JSON.stringify(re)}`);
  const k = path.join(H.h, 'k2.json');
  const swap = script({ ...H.tg }, `import { initOwnerKey } from 'SRC/owner.js'; const a = initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(path.join(H.h, 'k1.json'))}); const b = initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(k)}); console.log(JSON.stringify({ a: a.publicKey, b: b.publicKey }));`);
  const H2 = home('n3-swap');
  script({ ...H2.tg, LEEWAY_OWNER_PUBKEY: swap.a, LEEWAY_OWNER_KEY_FILE: path.join(H.h, 'k1.json') }, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; evaluateOwnerState({ write: true }); console.log('{}');`);
  const sw = script({ ...H2.tg, LEEWAY_OWNER_PUBKEY: swap.b, LEEWAY_OWNER_KEY_FILE: k }, `import { evaluateOwnerState, applyOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); applyOwnerState(ev);
    const { ownerChangeMessage } = await import('SRC/telegram.js'); const msg = ownerChangeMessage(ev.held[0]); console.log(JSON.stringify({ items: ev.held[0].items, buttons: msg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data.split(':')[0]) }));`);
  check('a key swapped for another key (a rotation) is not a removal: Confirm stays (the documented rotation path)', /the owner key changed from/.test(String(sw.items)) && JSON.stringify(sw.buttons) === '["oc","ox"]', JSON.stringify(sw).slice(0, 240));
}

/* ---------- 2. a custom ledger path with an owner key and no LEEWAY_OWNER_PUBKEY pin ---------- */
{
  const H = home('custom-ledger');
  fs.mkdirSync(H.d, { recursive: true });
  const k = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const custom = { ...H.env, LEEWAY_LEDGER: path.join(H.h, 'state', 'ledger.json') };
  const s = await serve(custom);
  check('custom LEEWAY_LEDGER, an owner key, no pin: a start WARNING with the exact fix', Boolean(k.publicKey) && /WARNING: LEEWAY_LEDGER is set \(a custom ledger path\) and LEEWAY_OWNER_PUBKEY is not[^\n]*only the pin keeps the owner key[^\n]*Fix: set LEEWAY_OWNER_PUBKEY=/.test(s.err) && s.err.includes(`LEEWAY_OWNER_PUBKEY=${k.publicKey}`), line(s.err, /WARNING: LEEWAY_LEDGER[^\n]*/));
  const doc = cli(custom, 'doctor');
  check('... doctor: a ✗ owner key pin row with the exact fix, and a non-zero exit', doc.status !== 0 && /✗ owner key pin +LEEWAY_LEDGER is set/.test(doc.stdout) && doc.stdout.includes(`set LEEWAY_OWNER_PUBKEY=${k.publicKey} in the environment of every MCP client and service`), (doc.stdout.match(/.*owner key pin.*(\n.*)?/) ?? [''])[0].slice(0, 300));
  const health = cli(custom, 'doctor', '--health');
  check('... doctor --health (the Docker HEALTHCHECK) does not fail over it', health.status === 0 && !/owner key pin/.test(health.stdout), health.stdout.trim().split('\n').slice(-2).join(' | ').slice(0, 200));
  const logOnly = { ...H.env, LEEWAY_LEDGER_LOG: path.join(H.h, 'state2', 'ledger.jsonl') };
  const s2 = await serve(logOnly);
  check('LEEWAY_LEDGER_LOG alone counts as a custom ledger path too', /WARNING: LEEWAY_LEDGER_LOG is set \(a custom ledger path\)/.test(s2.err), line(s2.err, /WARNING: LEEWAY_LEDGER[^\n]*/));
  const pinned = { ...custom, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s3 = await serve(pinned);
  const doc3 = cli(pinned, 'doctor');
  check('with LEEWAY_OWNER_PUBKEY pinned: no WARNING and no row', s3.budget != null && !/custom ledger path\) and LEEWAY_OWNER_PUBKEY is not/.test(s3.err) && !/owner key pin/.test(doc3.stdout), line(s3.err, /WARNING: LEEWAY_LEDGER[^\n]*/));
  const def = cli(H.env, 'doctor');
  check('the default ledger path with an unpinned key: no ✗ pin row (the owner state is checked against the ledger there)', !/owner key pin/.test(def.stdout), (def.stdout.match(/.*owner key.*/g) ?? []).join(' | ').slice(0, 200));
  const H2 = home('custom-nokey');
  const nokey = { ...H2.env, LEEWAY_LEDGER: path.join(H2.h, 'state', 'ledger.json') };
  const s4 = await serve(nokey);
  const doc4 = cli(nokey, 'doctor');
  check('a custom ledger path with no owner key at all: no pin WARNING or row (nothing to pin; the "owner key NONE" row says to create and pin one)', s4.budget != null && !/LEEWAY_OWNER_PUBKEY is not:/.test(s4.err) && !/owner key pin/.test(doc4.stdout) && /owner key +NONE/.test(doc4.stdout), (doc4.stdout.match(/.*owner key.*/g) ?? []).join(' | ').slice(0, 200));
}

/* ---------- 3. the key file watch sees a rewrite with its modification time reset ---------- */
{
  const H = home('watch');
  fs.mkdirSync(H.d, { recursive: true });
  const kf = path.join(H.d, 'owner-key.json');
  script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const r = script(H.env, `import { watchOwnerKeyFile } from 'SRC/ownerstate.js'; import fs from 'node:fs';
    const f = ${JSON.stringify(kf)}; fs.utimesSync(f, 1700000000, 1700000000); // a whole second: utimes can set it back exactly
    const alerts = []; const stop = watchOwnerKeyFile(f, (t) => alerts.push(t), 100);
    await new Promise((ok) => setTimeout(ok, 350)); const quiet = alerts.length;
    const st = fs.statSync(f); const text = fs.readFileSync(f, 'utf8');
    const i = text.indexOf('"publicKey"') + 30; const flip = text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
    fs.writeFileSync(f, flip); fs.utimesSync(f, 1700000000, 1700000000);
    const st2 = fs.statSync(f);
    await new Promise((ok) => setTimeout(ok, 500)); stop();
    console.log(JSON.stringify({ sameSize: st2.size === st.size, sameMtime: st2.mtimeMs === st.mtimeMs, mt: [st.mtimeMs, st2.mtimeMs], sameIno: st2.ino === st.ino, changed: flip !== text, quiet, alerts }));`);
  check('setup: same size, same modification time and same file id after the rewrite (what the 1.5.2 check compared)', r.sameSize === true && r.sameMtime === true && r.sameIno === true && r.changed === true, JSON.stringify(r).slice(0, 200));
  check('the watch sees it anyway: one "replaced" alert and an owner_key_file_changed ledger entry; nothing before it', r.quiet === 0 && r.alerts?.length === 1 && /was replaced while Leeway was running/.test(r.alerts[0]) && ledgerLines(H).filter((e) => e.kind === 'owner_key_file_changed').length === 1, JSON.stringify(r).slice(0, 240));
}

/* ---------- 4. the Telegram anchor acknowledgement is read in chunks ---------- */
{
  // the reader itself: a line across a chunk boundary, a character split between chunks, early stop, an overlong line
  const H0 = home('scan');
  const f = path.join(H0.h, 'scan.jsonl');
  const pad = 'x'.repeat((1 << 20) - 20);
  fs.writeFileSync(f, `${pad}\n{"kind":"hit","n":1,"s":"ä€😀 across the boundary"}\n${'y'.repeat(5 << 20)}"hit"\n{"kind":"hit","n":2}\n{"kind":"hit","n":3}`);
  const u = script(H0.env, `import { forEachLedgerLine } from 'SRC/ledgerscan.js'; const all = []; forEachLedgerLine(${JSON.stringify(f)}, '"hit"', (l) => { all.push(JSON.parse(l)); });
    const first = []; const stopped = forEachLedgerLine(${JSON.stringify(f)}, '"hit"', (l) => { first.push(JSON.parse(l).n); return true; });
    const none = forEachLedgerLine(${JSON.stringify(f + '.missing')}, 'x', () => true); console.log(JSON.stringify({ all, first, stopped, none }));`);
  check('forEachLedgerLine: a line across the 1 MiB chunk boundary is whole (multibyte characters intact), an overlong line is skipped, the last line without a newline is read, `true` stops it, a missing file is no lines', JSON.stringify(u.all?.map((e) => e.n)) === '[1,2,3]' && u.all[0].s === 'ä€😀 across the boundary' && JSON.stringify(u.first) === '[1]' && u.stopped === true && u.none === false, JSON.stringify(u).slice(0, 240));

  // the owner acknowledges a rewind while Telegram is down (the pin stays); the acknowledgement line crosses the 1 MiB
  // boundary of the chunked read; with Telegram back, a fresh process finds it and spends again
  const H = home('ack-chunks');
  const O = { ...H.tg, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const TARGET = (1 << 20) - 150;
  const b = script(O, `import { record } from 'SRC/policy.js'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
    const f = path.join(os.homedir(), '.leeway-mcp', 'ledger.jsonl'); const size = () => fs.statSync(f).size; const T = ${TARGET};
    const rec = (n) => record({ valueUsd: 0.01, counterparty: 'pad.example', memo: 'x'.repeat(n) });
    rec(100); const s0 = size(); rec(100); const b = size() - s0 - 100;
    while (T - size() > 2 * b + 3600) rec(1500);
    const s1 = size(); rec(100); const b2 = size() - s1 - 100; // measured again here (seq has more digits now)
    const g = T - size() - 2 * b2; const m1 = Math.floor(g / 2); rec(m1); rec(g - m1);
    const n = fs.readFileSync(f, 'utf8').trim().split('\\n').length; console.log(JSON.stringify({ size: size(), n, b }));`);
  script(O, `const { record } = await import('SRC/policy.js'); record({ valueUsd: 1, counterparty: 'shop.example', memo: 'a' }); record({ valueUsd: 1, counterparty: 'shop.example', memo: 'b' });
    const { startAnchor } = await import('SRC/tganchor.js'); await startAnchor({ log: () => {} }); console.log('{}');`);
  check('setup: a ledger of about 1 MiB whose entry N ends 150 bytes before the 1 MiB boundary; 2 more entries; the head N+2 is pinned', b.size === TARGET && pinnedSeq(H) === b.n + 2, `${JSON.stringify(b)} · pinned ${pinnedSeq(H)}`);
  // the rewind (keep N entries; ledger.head.json and the copies outside the state folder rewritten to match)
  const lf = path.join(H.d, 'ledger.jsonl');
  const lines = fs.readFileSync(lf, 'utf8').trim().split('\n');
  fs.writeFileSync(lf, lines.slice(0, b.n).join('\n') + '\n');
  const e = JSON.parse(lines[b.n - 1]);
  fs.writeFileSync(path.join(H.d, 'ledger.head.json'), JSON.stringify({ seq: e.seq, hash: e.hash, at: e.at }));
  for (const dir of [path.join(H.h, 'AppData', 'Local', 'leeway-mcp'), path.join(H.h, 'AppData', 'Roaming', 'leeway-mcp'), path.join(H.h, 'Library', 'Application Support', 'leeway-mcp'), path.join(H.h, 'Library', 'Preferences', 'leeway-mcp'), path.join(H.h, '.local', 'state', 'leeway-mcp'), path.join(H.h, '.config', 'leeway-mcp')]) {
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names.filter((x) => /^anchor-.*\.json$/.test(x))) { const d = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); d.hwm = { seq: e.seq, hash: e.hash, at: e.at }; fs.writeFileSync(path.join(dir, n), JSON.stringify(d)); }
  }
  const CHECK = `const { checkAnchor } = await import('SRC/tganchor.js'); const { ledgerRewind, evaluate } = await import('SRC/policy.js'); const a = await checkAnchor();
    const rw = ledgerRewind(); const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ state: a.state, rw, decision: d.decision, reasons: String(d.reasons) }));`;
  const before = script(O, CHECK);
  check('the rewind is caught by the pinned head (kind telegram)', before.state === 'checked' && before.rw?.rewound === true && before.rw.kind === 'telegram', JSON.stringify(before.rw ?? before).slice(0, 200));
  const own = script(O, `import { checkAnchor, publishAnchor } from 'SRC/tganchor.js'; import { acknowledgeRewind } from 'SRC/policy.js'; import fs from 'node:fs';
    await checkAnchor(); const st = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8')); st.down = true; fs.writeFileSync(process.env.TG_MOCK_STATE, JSON.stringify(st));
    const a = acknowledgeRewind({ by: 'cli' }); const pinned = await publishAnchor({ force: true }); console.log(JSON.stringify({ a, pinned }));`);
  setMock(H, { down: false });
  const text = fs.readFileSync(lf);
  const start = text.indexOf(Buffer.from('"rewind_acknowledged"'));
  const lineStart = text.lastIndexOf(0x0a, start) + 1, lineEnd = text.indexOf(0x0a, start);
  check('setup: the acknowledgement (made while Telegram was down, so the pin stays) is the line that crosses the 1 MiB chunk boundary', own.a?.telegram_anchor?.seq === b.n + 2 && own.pinned === false && lineStart === TARGET && lineStart < (1 << 20) && lineEnd > (1 << 20), `${JSON.stringify(own).slice(0, 160)} · line ${lineStart}..${lineEnd}`);
  const after = script(O, CHECK);
  // (the decision itself is needs_approval here: the 500+ padding payments of the last minutes hit the hourly velocity limit)
  check('with Telegram back, a fresh process finds the acknowledgement with the chunked reader: no rewind, nothing refused for one', after.state === 'checked' && after.rw?.rewound === false && !/went backwards|acknowledge-rewind/i.test(after.reasons), JSON.stringify(after).slice(0, 240));
  // an acknowledgement for another pin does not count
  const forged = script(O, `const { setTelegramAnchor, telegramAnchor, ledgerRewind } = await import('SRC/policy.js'); const { checkAnchor } = await import('SRC/tganchor.js'); await checkAnchor();
    setTelegramAnchor({ ...telegramAnchor(), hash: 'f'.repeat(64) }); console.log(JSON.stringify(ledgerRewind()));`);
  check('control: against a pin the acknowledgement does not name, the rewind still counts', forged.rewound === true && forged.kind === 'telegram', JSON.stringify(forged).slice(0, 200));
}

/* ---------- 5. nothing landed in the real profile ---------- */
{
  const real = path.join(os.homedir(), '.leeway-mcp');
  const dirs = fs.readdirSync(ROOT);
  check('every state folder of this run is under the scratch folder', dirs.length >= 5 && dirs.every((d) => !path.resolve(ROOT, d).startsWith(real)), ROOT);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall agent-proof-3 checks passed');
process.exit(failed ? 1 : 0);
