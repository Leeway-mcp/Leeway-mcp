// Owner Console screen, unit tests (offline, no DOM): the phone's protocol code (protocol.js) on its own and, when it is
// in this checkout or at LEEWAY_CONSOLE_WIRE, against console-core's wire.js (server/src/ownerconsole/wire.js): ids,
// the pairing string, the confirmation code both sides compute, the PIN key (NFKC), the envelope checks (signature,
// route, rollback, expiry), decisions and STOP verified by the machine side; the demo (a simulated Leeway, the real
// protocol) end to end; the start_param reader; the label Leeway accepts; the keystore's seq counter.
// Run: node site/app/screens/console/test/console.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '..');
const repo = path.resolve(dir, '../../../..');
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const throwsCode = async (fn, code) => { try { await fn(); return false; } catch (e) { return e.code === code; } };

const P = await import(pathToFileURL(path.join(dir, 'protocol.js')).href);
const { createDemo, DEMO_PIN } = await import(pathToFileURL(path.join(dir, 'demo.js')).href);
const { memoryKeystore, nextSeq } = await import(pathToFileURL(path.join(dir, 'keystore.js')).href);
const { startParamOf, meta } = await import(pathToFileURL(path.join(dir, 'index.js')).href);

/* ---------- basics ---------- */
check('meta: the console screen (CONTRACT.md shape)', meta.id === 'console' && typeof meta.title === 'string' && typeof meta.order === 'number' && Array.isArray(meta.needs));
check('canon: sorted keys, nested, arrays kept in order', P.canon({ b: 1, a: { d: [2, 1], c: 'x' } }) === '{"a":{"c":"x","d":[2,1]},"b":1}');
check('b64u round trip', P.b64u(P.unb64u('AQID_-8')) === 'AQID_-8');
const sup = await P.support();
check('support(): WebCrypto P-256 here; Node has no IndexedDB and says so', !sup.missing.includes('WebCrypto P-256') && sup.missing.includes('IndexedDB') && sup.ok === false, JSON.stringify(sup));

const machine = await P.newKeys({ extractable: true });
const device = await P.newKeys({ extractable: false });
check('ids: 22 base64url characters of SHA-256(raw signing key)', /^[A-Za-z0-9_-]{22}$/.test(device.id) && device.id === await P.idOf(device.signPub));

/* ---------- pairing ---------- */
const pair = P.randomB64u(16), Pk = P.random(16);
const parsedM = { pair, P: Pk, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub } };
const str = P.pairingString(parsedM);
check('pairing string: lc1_ and 222 characters', str.startsWith('lc1_') && str.length === 222, String(str.length));
const parsed = await P.parsePairing(`Open https://t.me/LeewayProBot/app?startapp=${str} on your phone`);
check('parsePairing finds the string inside a pasted t.me link', parsed && parsed.pair === pair && parsed.machine.id === machine.id && P.b64u(parsed.P) === P.b64u(Pk));
// a scanned QR code (the scanner's callback): the same rule as a pasted code, synchronous, the string alone
check('pairingInText: a QR holding the bare string or the t.me link gives the string alone', P.pairingInText(str) === str && P.pairingInText(`https://t.me/LeewayProBot/app?startapp=${str}`) === str && P.pairingInText(`${str.slice(0, 100)}\n${str.slice(100)}`) === str);
check('pairingInText: other QR codes (a URL, a wallet address, a short lc1_) keep the scanner open', P.pairingInText('https://leeway.icu/') === '' && P.pairingInText('0x' + 'ab'.repeat(20)) === '' && P.pairingInText(str.slice(0, 200)) === '' && P.pairingInText(null) === '');
check('a scanned string parses like a pasted one', (await P.parsePairing(P.pairingInText(`scan: ${str}`)))?.machine.id === machine.id);
const broken = str.slice(0, 40) + (str[40] === 'A' ? 'B' : 'A') + str.slice(41);
check('parsePairing refuses junk and a wrong version byte', (await P.parsePairing('hello')) === null && (await P.parsePairing('lc1_' + P.b64u(new Uint8Array(163)))) === null);
const brokenParsed = await P.parsePairing(broken);
check('a changed character in the keys gives another machine id (so another code)', !brokenParsed || brokenParsed.machine.id !== machine.id || brokenParsed.pair !== pair || P.b64u(brokenParsed.P) !== P.b64u(Pk));

const hello = await P.makeHello(device, parsed, { label: 'Arthur’s iPhone 15 🚀', pin: '246810' });
check('hello: label cleaned to what Leeway accepts', P.LABEL_RE.test(hello.label) && hello.label === "Arthur's iPhone 15", hello.label);
const opened = await P.machineOpen(machine, hello.env, { pair });
check('hello: the machine opens it (signed by the new device key, sealed to the machine)', opened.body.pair === pair && opened.body.signPub === device.signPub && opened.body.label === hello.label);
const codeM = await P.confirmationCode(parsedM, { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: hello.label });
check('confirmation code: XXXXX-XXXXX from the unambiguous alphabet', /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(hello.code), hello.code);
check('confirmation code: the machine side computes the same code', codeM === hello.code, `${codeM} vs ${hello.code}`);
const evil = await P.newKeys();
const evilHello = await P.makeHello(evil, parsed, { label: 'phone', pin: '246810' });
check('a swapped device key gives another code (the owner would not see it)', evilHello.code !== hello.code);

/* ---------- PIN ---------- */
check('validPin: 6 to 12 digits', P.validPin('246810') && P.validPin('123456789012') && !P.validPin('12345') && !P.validPin('1234567890123') && !P.validPin('12a456'));
const kA = P.b64u(await P.pinKeyOf('246810', device.id));
const kW = P.b64u(await P.pinKeyOf('２４６８１０', device.id)); // fullwidth digits from some keyboards
check('PIN key: NFKC, so fullwidth digits give the same key', kA === kW);
check('PIN key: bound to the device id', kA !== P.b64u(await P.pinKeyOf('246810', evil.id)));
check('PIN key: the one in the hello', opened.body.pinKey === kA);

/* ---------- envelopes from the machine ---------- */
const pairing = { machine: parsedM.machine, device };
const toDev = { id: device.id, boxPub: device.boxPub };
const st1 = await P.seal(machine, toDev, 'state', { kind: 'state', pending: [] }, { seq: 5, exp: Date.now() + 86_400_000 });
const o1 = await P.openFromMachine(pairing, st1, { lastStateSeq: 4 });
check('state: opens when signed by the paired machine key', o1.kind === 'state' && o1.seq === 5 && Array.isArray(o1.body.pending));
check('state: an older seq is refused (rollback)', await throwsCode(() => P.openFromMachine(pairing, st1, { lastStateSeq: 6 }), 'rollback'));
const forged = await P.seal(evil, toDev, 'state', { kind: 'state' }, { seq: 9 });
check('state: from another key is refused (route: not the paired machine id)', await throwsCode(() => P.openFromMachine(pairing, forged), 'route'));
check('state: from another key under the machine id is refused (signature)', await throwsCode(() => P.openFromMachine(pairing, { ...forged, from: machine.id }), 'signature'));
check('state: a changed field breaks the signature', await throwsCode(() => P.openFromMachine(pairing, { ...st1, seq: 99 }), 'signature'));
const old = await P.seal(machine, toDev, 'result', { ok: true }, { seq: 6, iat: Date.now() - 3_700_000, exp: Date.now() - 3_600_000 });
check('result: an expired envelope is refused', await throwsCode(() => P.openFromMachine(pairing, old), 'expired'));
const skew = await P.seal(machine, toDev, 'result', { ok: true }, { seq: 7, iat: Date.now() - 60_000, exp: Date.now() - 30_000 });
check('result: a few seconds past exp is still read (phone clocks drift)', (await P.openFromMachine(pairing, skew)).kind === 'result');
check('only state and result are read from the machine', await throwsCode(async () => P.openFromMachine(pairing, await P.seal(machine, toDev, 'decision', {}, { seq: 8 })), 'shape'));

/* ---------- commands the machine verifies ---------- */
const devRec = { signPub: device.signPub, pinKey: kA, label: hello.label };
const devices = new Map([[device.id, devRec]]);
const a = { id: 'A1B2C3D4E5F60718', params_hash: 'ph-1', c: 'c-1' };
const appr = await P.makeDecision(pairing, { a, decision: 'approve', pin: '246810', seq: 2 });
const mo = await P.machineOpen(machine, appr.env, { devices });
check('approve: signed decision + PIN tag verify on the machine side', (await P.machineCheckDecision(mo.dev, appr.env, mo.body)) === 'ok');
check('approve: names the request, params hash, content digest, a use-by time', mo.body.d.approval === a.id && mo.body.d.paramsHash === 'ph-1' && mo.body.d.c === 'c-1' && !Number.isNaN(Date.parse(mo.body.d.useBy)));
check('approve: command lifetime within PROTOCOL 1.1 (at most 5 minutes)', appr.env.exp - appr.env.iat <= 300_000 && appr.env.exp > appr.env.iat);
const wrong = await P.makeDecision(pairing, { a, decision: 'approve', pin: '135790', seq: 3 });
const mw = await P.machineOpen(machine, wrong.env, { devices });
check('approve with a wrong PIN: the machine says pin', (await P.machineCheckDecision(mw.dev, wrong.env, mw.body)) === 'pin');
const deny = await P.makeDecision(pairing, { a, decision: 'deny', seq: 4 });
const md = await P.machineOpen(machine, deny.env, { devices });
check('deny: no PIN needed, verifies', (await P.machineCheckDecision(md.dev, deny.env, md.body)) === 'ok' && md.body.pin == null && md.body.d.useBy == null);
const stop = await P.makeStop(pairing, { reason: 'from the phone', seq: 5 });
const ms = await P.machineOpen(machine, stop.env, { devices });
check('STOP: signed, no PIN, verifies', (await P.machineCheckStop(ms.dev, stop.env, ms.body)) === 'ok');
const swapped = { ...appr.env, n: stop.env.n };
check('a decision with a field swapped from another envelope is refused', await P.machineOpen(machine, swapped, { devices }).then(() => false, () => true));

/* ---------- console-core's wire.js, when present ---------- */
const wirePath = [process.env.LEEWAY_CONSOLE_WIRE, path.join(repo, 'server/src/ownerconsole/wire.js')].find((x) => x && fs.existsSync(x));
if (wirePath) {
  const W = await import(pathToFileURL(wirePath).href);
  check('wire.js: same canonical JSON', W.canon({ b: 1, a: { d: [2, 1], c: 'x' } }) === P.canon({ b: 1, a: { d: [2, 1], c: 'x' } }));
  check('wire.js: same id for the device key', W.idOf(device.signPub) === device.id);
  check('wire.js: the phone\'s envelope passes its shape and freshness checks', !W.shapeProblem(appr.env) && !W.freshnessProblem(appr.env), String(W.shapeProblem(appr.env) ?? W.freshnessProblem(appr.env) ?? ''));
  check('wire.js: the phone\'s envelope signature verifies, a changed one does not', W.envelopeSigned(appr.env, W.publicFromB64u(device.signPub)) === true && W.envelopeSigned({ ...appr.env, seq: 77 }, W.publicFromB64u(device.signPub)) === false);
  const wp = W.parsePairing(str);
  check('wire.js: reads the phone-side pairing string the same way', wp.pair === pair && wp.secret === P.b64u(Pk) && wp.machine === machine.id);
  check('wire.js: the pairing string it writes is the same', W.pairingString({ pair, secret: P.b64u(Pk), signPub: machine.signPub, boxPub: machine.boxPub }) === str);
  check('wire.js: the same confirmation code', W.pairCode({ secret: P.b64u(Pk), pair, machine: parsedM.machine, device: { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: hello.label } }) === hello.code);
  check('wire.js: the same PIN key (NFKC too)', W.b64u(W.pinKeyOf('２４６８１０', device.id)) === kA);
} else console.log('(wire.js not in this checkout and LEEWAY_CONSOLE_WIRE unset: the cross-check with console-core runs in community/crew/test/console-e2e.test.mjs when it is)');

/* ---------- start_param and labels ---------- */
check('startParamOf: the full lc1_ string from raw initData (the shell stops at 64 chars)', startParamOf(`query_id=x&start_param=${str}&auth_date=1&hash=y`) === str);
check('startParamOf: anything else is ignored', startParamOf('start_param=hello') === '' && startParamOf('') === '' && startParamOf(null) === '');
check('cleanLabel: never empty, never over 40, only what Leeway accepts', P.cleanLabel('🙂🙂') === 'Phone' && P.cleanLabel('x'.repeat(90)).length === 40 && P.LABEL_RE.test(P.cleanLabel('<b>Pixel 8</b>; rm -rf /')));

/* ---------- keystore ---------- */
const ks = memoryKeystore();
const rec = { machineId: 'm1', seq: 1 };
await ks.put(rec);
const s1 = await nextSeq(ks, rec), s2 = await nextSeq(ks, rec);
check('keystore: seq grows and is saved', s2 === s1 + 1 && (await ks.get('m1')).seq === s2);

/* ---------- the demo ---------- */
{
  const got = [];
  const results = [];
  const demo = await createDemo({ onEnv: (m) => { got.push(m); if (m.kind === 'result') results.push(m.body); }, onRefused: (r) => got.push({ refused: r }), latency: [1, 2] });
  demo.link.start();
  const wait = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };
  check('demo: a signed state arrives and opens with the real checks', await wait(() => got.some((m) => m.kind === 'state')));
  const state = () => [...got].reverse().find((m) => m.kind === 'state')?.body;
  check('demo: clearly a demo (version "demo", example.* hosts only)', state().machine.version === 'demo' && state().pending.every((x) => !/\.(com|io|org|xyz)\b/.test(`${x.summary} ${x.counterparty}`)));
  const first = state().pending[0];
  const p2 = { machine: demo.rec.machine, device: demo.rec.device };
  await demo.link.send((await P.makeDecision(p2, { a: first, decision: 'approve', pin: '000000', seq: 2 })).env);
  check('demo: a wrong PIN is refused with tries left', await wait(() => results.some((r) => r.code === 'pin')) && await wait(() => state().console.pin_tries_left === 4));
  await demo.link.send((await P.makeDecision(p2, { a: first, decision: 'approve', pin: DEMO_PIN, seq: 3 })).env);
  check('demo: the right PIN approves, the request leaves the inbox', await wait(() => results.some((r) => r.ok && r.kind === 'decision')) && await wait(() => !state().pending.some((x) => x.id === first.id)));
  await demo.link.send((await P.makeStop(p2, { seq: 4 })).env);
  check('demo: STOP is confirmed and the state shows it', await wait(() => results.some((r) => r.ok && r.kind === 'stop')) && await wait(() => !!state().stop));
  const second = state().pending[0];
  await demo.link.send((await P.makeDecision(p2, { a: second, decision: 'approve', pin: DEMO_PIN, seq: 5 })).env);
  check('demo: while stopped nothing can be approved', await wait(() => results.some((r) => r.code === 'refused')));
  check('demo: no message was refused by the phone', !got.some((m) => m.refused));
  demo.link.stop();
}

console.log(`\nconsole screen: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
