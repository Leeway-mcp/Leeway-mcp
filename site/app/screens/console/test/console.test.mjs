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

/* ---------- pairing (v2: commit, then reveal) ---------- */
const pair = P.randomB64u(16);
const parsedM = { pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub } };
const str = P.pairingString(parsedM);
check('pairing string: lc2_ and 200 characters, no secret (version, pair id, machine public keys)', str.startsWith('lc2_') && str.length === 200 && P.unb64u(str.slice(4))[0] === 2, String(str.length));
const parsed = await P.parsePairing(`Open https://t.me/LeewayProBot/app?startapp=${str} on your phone`);
check('parsePairing finds the string inside a pasted t.me link', parsed && parsed.pair === pair && parsed.machine.id === machine.id && !('P' in parsed));
const broken = str.slice(0, 40) + (str[40] === 'A' ? 'B' : 'A') + str.slice(41);
check('parsePairing refuses junk and a wrong version byte', (await P.parsePairing('hello')) === null && (await P.parsePairing('lc2_' + P.b64u(new Uint8Array(147)))) === null);
const v1str = 'lc1_' + P.b64u(Uint8Array.from({ length: 163 }, (_, i) => (i === 0 ? 1 : i === 33 || i === 98 ? 4 : i)));
check('a v1 pairing string (older leeway-mcp) is not parsed, and isOldPairing says so (the screen says to update)', (await P.parsePairing(v1str)) === null && P.isOldPairing(v1str) && !P.isOldPairing(str));
const brokenParsed = await P.parsePairing(broken);
check('a changed character in the keys gives another machine id (so another code)', !brokenParsed || brokenParsed.machine.id !== machine.id || brokenParsed.pair !== pair);

const cm = await P.makeCommit(device, parsed, { label: 'Arthur’s iPhone 15 🚀', pin: '246810' });
check('commit: label cleaned to what Leeway accepts', P.LABEL_RE.test(cm.pending.label) && cm.pending.label === "Arthur's iPhone 15", cm.pending.label);
const opened = await P.machineOpen(machine, cm.env, { pair });
check('commit: the machine opens it (signed by the new device key, sealed to the machine); no PIN key and no nd in it', opened.body.pv === 2 && opened.body.pair === pair && opened.body.signPub === device.signPub && opened.body.label === cm.pending.label && opened.body.commit === cm.pending.commit && !('pinKey' in opened.body) && !('nd' in opened.body));
const nm = P.randomB64u(32);
const nonceEnv = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 2, pair, commit: cm.pending.commit, nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: the phone takes the machine nonce for its own commitment', (await P.openNonce(parsed, device, nonceEnv, cm.pending)) === nm);
const otherNonce = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 2, pair, commit: P.randomB64u(32), nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: one bound to another commitment is refused (a relay that committed its own key first)', await throwsCode(() => P.openNonce(parsed, device, otherNonce, cm.pending), 'pair'));
const evil = await P.newKeys();
const evilNonce = await P.seal(evil, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 2, pair, commit: cm.pending.commit, nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: one not signed by the machine key from the pairing string is refused', await throwsCode(() => P.openNonce(parsed, device, { ...evilNonce, from: machine.id }, cm.pending), 'signature'));
check('reveal: refused before a nonce (nothing is revealed early)', await throwsCode(() => P.makeReveal(device, parsed, cm.pending, null), 'pair'));
const rv = await P.makeReveal(device, parsed, cm.pending, nm);
const committed = { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: cm.pending.label, commit: cm.pending.commit };
const ro = await P.machineOpen(machine, rv.env, { pair, devices: new Map([[device.id, committed]]) });
check('reveal: the machine opens it and nd opens the commitment', ro.body.nd === cm.pending.nd && ro.body.commit === cm.pending.commit);
const codeM = await P.confirmationCode(parsedM, { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: cm.pending.label }, { commit: cm.pending.commit, nm, nd: ro.body.nd });
check('confirmation code: XXXXX-XXXXX from the unambiguous alphabet', /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(rv.code), rv.code);
check('confirmation code: the machine side computes the same code', codeM === rv.code, `${codeM} vs ${rv.code}`);
const evilCm = await P.makeCommit(evil, parsed, { label: 'phone', pin: '246810' });
const evilRv = await P.makeReveal(evil, parsed, evilCm.pending, nm);
check('a swapped device key gives another code (the owner would not see it)', evilRv.code !== rv.code);
const forgedNd = { ...cm.pending, nd: P.randomB64u(32) };
check('reveal with another nd: the machine refuses it (it does not open the commitment)', await P.machineOpen(machine, (await P.makeReveal(device, parsed, forgedNd, nm)).env, { pair, devices: new Map([[device.id, committed]]) }).then(() => false, () => true));

/* ---------- clock offset (red team UI note) ---------- */
check('noteClock: the largest offset wins (a delayed or replayed state cannot pull it back), junk is ignored', P.noteClock(null, 10_000, 4_000) === 6_000 && P.noteClock(6_000, 10_000, 9_000) === 6_000 && P.noteClock(6_000, 20_000, 10_000) === 10_000 && P.noteClock(5, 'x', 1) === 5 && P.noteClock(null, -1, 1) === null);
{
  // a phone 9 minutes behind Leeway: with the offset, a STOP's iat is on Leeway's clock (within 2 min skew, not expired)
  const lag = 9 * 60_000, now = Date.now();
  const off = P.noteClock(null, now, now - lag);
  const st = await P.makeStop({ machine: parsedM.machine, device }, { seq: 9, iat: Date.now() - lag + off });
  check('a STOP made with the offset carries Leeway\'s time (a phone 9 min behind is no longer refused as expired)', Math.abs(st.env.iat - Date.now()) < 5_000 && st.env.exp > Date.now());
}

/* ---------- PIN ---------- */
check('validPin: 6 to 12 digits', P.validPin('246810') && P.validPin('123456789012') && !P.validPin('12345') && !P.validPin('1234567890123') && !P.validPin('12a456'));
const kA = P.b64u(await P.pinKeyOf('246810', device.id));
const kW = P.b64u(await P.pinKeyOf('２４６８１０', device.id)); // fullwidth digits from some keyboards
check('PIN key: NFKC, so fullwidth digits give the same key', kA === kW);
check('PIN key: bound to the device id', kA !== P.b64u(await P.pinKeyOf('246810', evil.id)));
check('PIN key: the one in the reveal (not in the commitment)', ro.body.pinKey === kA);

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
const devRec = { signPub: device.signPub, pinKey: kA, label: cm.pending.label };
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
  check('wire.js: reads the phone-side pairing string the same way (v2, no secret)', wp.pair === pair && !('secret' in wp) && wp.machine === machine.id);
  check('wire.js: the pairing string it writes is the same', W.pairingString({ pair, signPub: machine.signPub, boxPub: machine.boxPub }) === str);
  const dv = { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: cm.pending.label };
  check('wire.js: the same commitment', W.pairCommit({ pair, device: dv, nd: cm.pending.nd }) === cm.pending.commit);
  check('wire.js: the same confirmation code', W.pairCode({ pair, machine: parsedM.machine, device: dv, commit: cm.pending.commit, nm, nd: cm.pending.nd }) === rv.code);
  check('wire.js: the phone\'s pair-commit and pair-reveal pass its shape check', !W.shapeProblem(cm.env) && !W.shapeProblem(rv.env));
  let v1 = ''; try { W.parsePairing(v1str); } catch (e) { v1 = e.message; }
  check('wire.js: refuses a v1 string with the update words', /older Leeway/.test(v1));
  check('wire.js: the same PIN key (NFKC too)', W.b64u(W.pinKeyOf('２４６８１０', device.id)) === kA);
} else console.log('(wire.js not in this checkout and LEEWAY_CONSOLE_WIRE unset: the cross-check with console-core runs in community/crew/test/console-e2e.test.mjs when it is)');

/* ---------- start_param and labels ---------- */
check('startParamOf: the full lc2_ string from raw initData (the shell stops at 64 chars)', startParamOf(`query_id=x&start_param=${str}&auth_date=1&hash=y`) === str);
check('startParamOf: an old lc1_ string is passed on (so the screen can say to update)', startParamOf(`start_param=${v1str}`) === v1str);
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
