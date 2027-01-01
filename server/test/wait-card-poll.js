// The server's wait poll (1.15, docs/LOOSEN_DELAY.md, index.js scheduleLoosenings): a running server reads the ledger's
// lock, wait and cancel entries every minute by their content, and an owner identity wait it did not start (another
// process with the owner passphrase, a script) sends its Cancel card to the owner's Telegram chat. Covered here, with a
// live stdio server:
//   1. the ledger unchanged: no card (nothing is sent over several polls);
//   2. a wait started by another process: one card to the owner chat, with the Cancel button of that change, and a
//      WARNING line on stderr; no second card for the same wait over later polls;
//   3. the wait cancelled and a new one started (another wait of the same change): one card for the new wait;
//   4. the ledger unreadable for a while (EACCES on open): the server keeps running, and once it can read the ledger
//      again no card is sent twice; it says once that the ledger cannot be read, and once that it can again.
// The Telegram Bot API is a mock (test/fixtures/tg-mock.mjs) and the bot token a made-up one; the server's one-minute
// poll runs every 250 ms here (a preload shortens that interval only). Offline. Scratch HOME, USERPROFILE, APPDATA,
// LOCALAPPDATA, TEMP and state paths; LEEWAY_* is cleared first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-wait-card-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
delete process.env.TG_MOCK_STATE;
const H = path.join(ROOT, 'home');
for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
const MOCK_STATE = path.join(ROOT, 'tg-mock.json');
fs.writeFileSync(MOCK_STATE, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [] }));
const LEDGER = path.join(H, '.leeway-mcp', 'ledger.jsonl'); // the default ledger path under the scratch HOME
const FAIL_FLAG = path.join(ROOT, 'ledger-unreadable');
const ENV = {
  ...process.env, HOME: H, USERPROFILE: H, APPDATA: path.join(ROOT, 'appdata'), LOCALAPPDATA: path.join(ROOT, 'localappdata'),
  TEMP: path.join(ROOT, 'tmp'), TMP: path.join(ROOT, 'tmp'), TMPDIR: path.join(ROOT, 'tmp'),
  LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_LOOSEN_DELAY: '1m', LEEWAY_OWNER_KEY_FILE: path.join(ROOT, 'owner-key.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242',
  TG_MOCK_STATE: MOCK_STATE, FAST_POLL_MS: '250', LEDGER_FAIL_FLAG: FAIL_FLAG, LEDGER_PATH: LEDGER,
};
const PASS = 'correct horse battery staple';

// the preload of the server: its wait poll (the one-minute interval set by scheduleLoosenings, and only that one) runs
// every FAST_POLL_MS, and while LEDGER_FAIL_FLAG exists opening the ledger fails as a permission error would
const PRELOAD = path.join(ROOT, 'preload.mjs');
fs.writeFileSync(PRELOAD, `
import fs from 'node:fs';
import path from 'node:path';
const realInterval = globalThis.setInterval;
globalThis.setInterval = function (fn, ms, ...rest) {
  if (ms === 60000 && /scheduleLoosenings/.test(new Error().stack ?? '')) ms = Number(process.env.FAST_POLL_MS);
  return realInterval.call(this, fn, ms, ...rest);
};
const LEDGER = path.resolve(process.env.LEDGER_PATH), FLAG = process.env.LEDGER_FAIL_FLAG;
const realOpen = fs.openSync;
fs.openSync = function (p, ...rest) {
  if (FLAG && typeof p === 'string' && path.resolve(p) === LEDGER && fs.existsSync(FLAG)) {
    const e = new Error("EACCES: permission denied, open '" + p + "'"); e.code = 'EACCES'; e.errno = -4092; e.syscall = 'open'; e.path = p; throw e;
  }
  return realOpen.call(this, p, ...rest);
};
`);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${cond || !extra ? '' : `  · ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`}`); if (cond) passed++; else failed++; };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const SRC = (f) => JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', f)).href);

// a helper process with the owner passphrase (not the server): prints RESULT <json>
function helper(body) {
  const script = `
    const owner = await import(${SRC('owner.js')});
    const O = await import(${SRC('ownerstate.js')});
    const crypto = await import('node:crypto');
    const fs = await import('node:fs');
    const out = {};
    ${body}
    console.log('RESULT ' + JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ['--import', MOCK, '--input-type=module', '-e', script], { env: ENV, encoding: 'utf8', timeout: 120000, cwd: path.join(HERE, '..') });
  const line = (r.stdout.split('\n').find((l) => l.startsWith('RESULT ')) ?? '').slice(7);
  try { return JSON.parse(line); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
const mock = () => { try { return JSON.parse(fs.readFileSync(MOCK_STATE, 'utf8')); } catch { return { calls: [] }; } };
const sends = () => (mock().calls ?? []).filter((c) => c.method === 'sendMessage');
const cardsOf = (change) => sends().filter((c) => (c.body?.reply_markup?.inline_keyboard ?? []).flat().some((b) => String(b.callback_data ?? '').startsWith(`lx:${change}:`)));

// the owner key and the anchored owner state (1 minute loosen delay, the Telegram owner chat)
helper(`owner.initOwnerKey(${JSON.stringify(PASS)});`);
const init = helper(`
  const ev = O.evaluateOwnerState({ write: true });
  out.delay = ev.accepted.limits.loosenDelaySeconds;
  out.key = ev.accepted.owner.mode;
`);
check('setup: an owner key and a 1 minute loosen delay are anchored', init.delay === 60 && init.key === 'key', init);

// the server (stdio); its stderr is kept
let stderr = '', exited = null;
const srv = spawn(process.execPath, ['--import', MOCK, '--import', pathToFileURL(PRELOAD).href, SERVER], { env: ENV, cwd: path.join(HERE, '..'), stdio: ['pipe', 'ignore', 'pipe'] });
srv.stderr.setEncoding('utf8');
srv.stderr.on('data', (d) => { stderr += d; });
srv.on('exit', (code, sig) => { exited = { code, sig }; });
const until = async (cond, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(100); } return cond(); };

try {
  // the start has settled when the wait poll is armed (the start log is out and the Telegram anchor is read)
  await until(() => /\bstdio\b/i.test(stderr) && exited == null, 30000);
  await sleep(2500);
  check('the server runs', exited == null, stderr.slice(-1500));

  // 1. nothing changes in the ledger: several polls, nothing sent
  const n0 = sends().length;
  await sleep(2000);
  check('1. ledger unchanged: no message over 8 polls', sends().length === n0, sends().slice(n0).map((c) => c.body?.text?.slice(0, 80)));

  // 2. another process starts an owner identity wait (a new owner key, confirmed once with the owner key)
  const w1 = helper(`
    const key = owner.unlockOwnerKey(${JSON.stringify(PASS)});
    const f = O.fold(O.readRecords(O.ownerStateFile).records);
    const B = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const NEW = { ...f.accepted, owner: { mode: 'key', key: B } };
    const h = { v: 1, at: new Date().toISOString(), kind: 'held', change: O.changeId(f.acceptedHash, O.stateHash(NEW)), nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from: f.acceptedHash, to: O.stateHash(NEW), state: NEW, knows: O.KNOWS, items: O.looser(f.accepted, NEW) };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(h) + '\\n');
    const r = O.decideChange(h.change, { signer: key, by: 'cli' });
    out.change = h.change;
    out.started = r.waiting?.started === true;
    out.waits = O.identityWaits(O.evaluateOwnerState()).length;
  `);
  check('2. a helper process (not the server) starts an identity wait', w1.started === true && w1.waits === 1, w1);
  const C = w1.change;
  const carded = await until(() => cardsOf(C).length >= 1, 10000);
  check('2. the server sends the Cancel card of that wait to the owner chat', carded && cardsOf(C)[0].body.chat_id === '4242', { cards: cardsOf(C).length, tail: stderr.slice(-600) });
  const card = cardsOf(C)[0]?.body;
  check('2. ... a wait card: it names the change, says it is not in force, and its button cancels it',
    /not applied|not in force/i.test(card?.text ?? '') && String(card?.text ?? '').includes(C) && /Cancel/.test(card?.reply_markup?.inline_keyboard?.[0]?.[0]?.text ?? ''), card?.text?.slice(0, 400));
  check('2. ... and a WARNING line on stderr names it', new RegExp(`WARNING: .*${C}`).test(stderr), stderr.slice(-800));
  await sleep(2000);
  check('2. the same wait, later polls: no second card', cardsOf(C).length === 1, cardsOf(C).length);

  // 3. the wait is cancelled and a new one starts (the same change): its own card, once
  const w2 = helper(`
    const key = owner.unlockOwnerKey(${JSON.stringify(PASS)});
    const c = O.cancelLoosening(${JSON.stringify(C)}, { by: 'cli' });
    out.cancelled = c.waitCancelled === true;
    await new Promise((ok) => setTimeout(ok, 1100)); // a later start time than the first wait
    const r = O.decideChange(${JSON.stringify(C)}, { signer: key, by: 'cli' });
    out.started = r.waiting?.started === true;
  `);
  check('3. the helper cancels the wait and starts a new one', w2.cancelled === true && w2.started === true, w2);
  const second = await until(() => cardsOf(C).length >= 2, 10000);
  check('3. the new wait gets its own card', second, cardsOf(C).length);
  await sleep(2000);
  check('3. ... once (two cards in all)', cardsOf(C).length === 2, cardsOf(C).length);

  // 4. the ledger cannot be opened for a while (a permission error): the server keeps running
  const before = cardsOf(C).length, errAt = stderr.length;
  fs.writeFileSync(FAIL_FLAG, '');
  await sleep(2500);
  check('4. ledger unreadable: the server keeps running (10 polls)', exited == null, stderr.slice(errAt).slice(-1500));
  check('4. ... no card is sent while it cannot be read', cardsOf(C).length === before, cardsOf(C).length);
  check('4. ... no uncaught error on stderr', !/Uncaught|UnhandledPromiseRejection|TypeError|ReferenceError|at file:/.test(stderr.slice(errAt)), stderr.slice(errAt).slice(-1500));
  const during = stderr.slice(errAt);
  const warns = (during.match(/WARNING: the ledger's owner safety entries cannot be read now/g) ?? []).length;
  check('4. ... a WARNING says so once (not at every poll), and names the error', warns === 1 && /EACCES/.test(during), during.slice(-800));
  fs.rmSync(FAIL_FLAG, { force: true });
  await sleep(2500);
  check('4. readable again: still running', exited == null, stderr.slice(errAt).slice(-1500));
  check('4. ... and no card is sent twice (the wait was carded already)', cardsOf(C).length === before, cardsOf(C).length);
  const after = stderr.slice(errAt);
  check('4. ... it says once that the ledger can be read again, and the WARNING is not repeated', (after.match(/owner safety entries can be read again/g) ?? []).length === 1 && (after.match(/entries cannot be read now/g) ?? []).length === 1, after.slice(-800));
} finally {
  try { srv.stdin.end(); } catch { /* gone */ }
  srv.kill();
  await until(() => exited != null, 10000);
}

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* left in the scratch TEMP */ }
process.exit(failed ? 1 : 0);
