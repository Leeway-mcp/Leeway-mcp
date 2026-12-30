// Owner Console screen, unit tests (offline, no DOM): the phone's protocol code (protocol.js) on its own and, when it is
// in this checkout or at LEEWAY_CONSOLE_WIRE, against console-core's wire.js (server/src/ownerconsole/wire.js): ids,
// the pairing string, pairing exchange v3 (both codes, the confirmation, the PIN key keyed by the phone's secret, NFKC),
// the envelope checks (signature, route, rollback, expiry, ids that are not the keys' hashes), the clock offset, decisions
// and STOP verified by the machine side; the demo (a simulated Leeway, the real protocol) end to end; the start_param
// reader; the label Leeway accepts; the keystore's seq counter and its record checks. Also the reviewer's p4 (hands-on
// review of console v2, sections A to D) as regression checks: a phishing pairing link, a stale state, a poisoned clock
// offset, a tampered keystore record.
// Run: node site/app/screens/console/test/console.test.mjs
import '../../../core/test/webcrypto.mjs'; // Node 18: WebCrypto as a global, as in the browser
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
const { memoryKeystore, nextSeq, loadRecords } = await import(pathToFileURL(path.join(dir, 'keystore.js')).href);
const { createRelayLink } = await import(pathToFileURL(path.join(dir, 'link.js')).href);
const { startParamOf, meta, plainEngine, plainSummary, plainOnchain } = await import(pathToFileURL(path.join(dir, 'index.js')).href);
const { plainLine } = await import(pathToFileURL(path.join(dir, 'livedemo.js')).href);

/* ---------- basics ---------- */
check('meta: the console screen (CONTRACT.md shape)', meta.id === 'console' && typeof meta.title === 'string' && typeof meta.order === 'number' && Array.isArray(meta.needs));
check('canon: sorted keys, nested, arrays kept in order', P.canon({ b: 1, a: { d: [2, 1], c: 'x' } }) === '{"a":{"c":"x","d":[2,1]},"b":1}');
check('b64u round trip', P.b64u(P.unb64u('AQID_-8')) === 'AQID_-8');
const sup = await P.support();
check('support(): WebCrypto P-256 here; Node has no IndexedDB and says so', !sup.missing.includes('WebCrypto P-256') && sup.missing.includes('IndexedDB') && sup.ok === false, JSON.stringify(sup));

const machine = await P.newKeys({ extractable: true });
const device = await P.newKeys({ extractable: false });
device.pinSecret = await P.newPinSecret();
check('ids: 22 base64url characters of SHA-256(raw signing key)', /^[A-Za-z0-9_-]{22}$/.test(device.id) && device.id === await P.idOf(device.signPub));

/* ---------- pairing (string v2; exchange v3: commit, reveal, a code each way, confirm) ---------- */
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
const fpM = await P.fingerprintOf(machine.signPub);
check('fingerprint: the terminal\'s format (8 bytes of SHA-256 of the key, hex pairs with colons)', /^([0-9A-F]{2}:){7}[0-9A-F]{2}$/.test(fpM), fpM);

const cm = await P.makeCommit(device, parsed, { label: 'Arthur’s iPhone 15 🚀' });
check('commit: label cleaned to what Leeway accepts', P.LABEL_RE.test(cm.pending.label) && cm.pending.label === "Arthur's iPhone 15", cm.pending.label);
const opened = await P.machineOpen(machine, cm.env, { pair });
check('commit: exchange v3 (pv 3); the machine opens it; no PIN key and no nd in it', opened.body.pv === 3 && opened.body.pair === pair && opened.body.signPub === device.signPub && opened.body.label === cm.pending.label && opened.body.commit === cm.pending.commit && !('pinKey' in opened.body) && !('nd' in opened.body));
check('commit: nothing secret is kept for it either (the PIN comes after both codes)', !('pinKey' in cm.pending) && Object.keys(cm.pending).sort().join() === 'commit,label,nd,nm');
const nm = P.randomB64u(32);
const nonceEnv = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 3, pair, commit: cm.pending.commit, nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: the phone takes the machine nonce for its own commitment', (await P.openNonce(parsed, device, nonceEnv, cm.pending)) === nm);
const v2Nonce = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 2, pair, commit: cm.pending.commit, nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: one from an older leeway-mcp (exchange v2) is refused', await throwsCode(() => P.openNonce(parsed, device, v2Nonce, cm.pending), 'pair'));
const otherNonce = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 3, pair, commit: P.randomB64u(32), nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: one bound to another commitment is refused (a relay that committed its own key first)', await throwsCode(() => P.openNonce(parsed, device, otherNonce, cm.pending), 'pair'));
const evil = await P.newKeys();
evil.pinSecret = await P.newPinSecret();
const evilNonce = await P.seal(evil, { id: device.id, boxPub: device.boxPub }, 'pair-nonce', { pv: 3, pair, commit: cm.pending.commit, nm }, { seq: 1, exp: Date.now() + 600_000 });
check('nonce: one not signed by the machine key from the pairing string is refused', await throwsCode(() => P.openNonce(parsed, device, { ...evilNonce, from: machine.id }, cm.pending), 'signature'));
check('reveal: refused before a nonce (nothing is revealed early)', await throwsCode(() => P.makeReveal(device, parsed, cm.pending, null), 'pair'));
const rv = await P.makeReveal(device, parsed, cm.pending, nm);
const committed = { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: cm.pending.label, commit: cm.pending.commit };
const ro = await P.machineOpen(machine, rv.env, { pair, devices: new Map([[device.id, committed]]) });
check('reveal: the machine opens it and nd opens the commitment; it carries no PIN key (F1)', ro.body.nd === cm.pending.nd && ro.body.commit === cm.pending.commit && !('pinKey' in ro.body));
const nonces = { commit: cm.pending.commit, nm, nd: ro.body.nd };
const codeM = await P.confirmationCode(parsedM, committed, nonces);
check('confirmation code: XXXXX-XXXXX from the unambiguous alphabet', /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/.test(rv.code), rv.code);
check('confirmation code: the machine side computes the same code', codeM === rv.code, `${codeM} vs ${rv.code}`);
const code2 = await P.terminalCode(parsedM, committed, nonces);
check('code2 (the terminal\'s): XXXXX-XXXXX, not the phone\'s code', /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code2) && code2 !== rv.code);
check('code2: the phone recognises the terminal\'s code (case, spaces and dashes do not count), nothing else', await P.terminalCodeOk(device, parsed, cm.pending, code2.toLowerCase().replace('-', ' ')) && !(await P.terminalCodeOk(device, parsed, cm.pending, rv.code)) && !(await P.terminalCodeOk(device, parsed, cm.pending, 'ZZZZZ-ZZZZZ')));
check('confirm: refused with any code but the terminal\'s (nothing is sealed)', await throwsCode(() => P.makeConfirm(device, parsed, cm.pending, { code2: rv.code, pin: '246810', pinSecret: device.pinSecret }), 'code2'));
check('confirm: refused without a valid PIN', await throwsCode(() => P.makeConfirm(device, parsed, cm.pending, { code2, pin: '12', pinSecret: device.pinSecret }), 'pin'));
const cf = await P.makeConfirm(device, parsed, cm.pending, { code2, pin: '246810', pinSecret: device.pinSecret });
const co = await P.machineOpen(machine, cf.env, { pair, devices: new Map([[device.id, committed]]) });
check('confirm: the machine opens it; its confirmation is the HMAC of code2 over the transcript', co.kind === 'pair-confirm' && co.body.confirm === await P.confirmTag(code2, P.pairTranscript(parsedM, committed, nonces)) && cf.env.n === cf.n);
const evilCm = await P.makeCommit(evil, parsed, { label: 'phone' });
const evilRv = await P.makeReveal(evil, parsed, evilCm.pending, nm);
check('a swapped device key gives another code (the owner would not see it)', evilRv.code !== rv.code);
const forgedNd = { ...cm.pending, nd: P.randomB64u(32) };
check('reveal with another nd: the machine refuses it (it does not open the commitment)', await P.machineOpen(machine, (await P.makeReveal(device, parsed, forgedNd, nm)).env, { pair, devices: new Map([[device.id, committed]]) }).then(() => false, () => true));

/* ---------- clock offset (hands-on review F5) ---------- */
{
  const c = P.newClock();
  P.noteStateClock(c, { generatedAt: 10_000, arrivedAt: 4_000, seq: 5, online: true });
  check('clock: one state sample is not enough (a stale state after a cold start cannot set it)', P.clockOffset(c) === 0);
  P.noteStateClock(c, { generatedAt: 10_000, arrivedAt: 4_000, seq: 5, online: true });
  P.noteStateClock(c, { generatedAt: 10_000, arrivedAt: 4_000, seq: 4, online: true });
  P.noteStateClock(c, { generatedAt: 10_000, arrivedAt: 4_000, seq: 9, online: false });
  check('clock: a replayed (same or older seq) state and one while Leeway was offline are not samples', c.st.length === 1);
  P.noteStateClock(c, { generatedAt: 20_000, arrivedAt: 14_100, seq: 6, online: true });
  P.noteStateClock(c, { generatedAt: 30_000, arrivedAt: 24_050, seq: 7, online: true });
  check('clock: three fresh samples that agree give their median', P.clockOffset(c) === 5_950, String(P.clockOffset(c)));
  P.noteStateClock(c, { generatedAt: Date.now() - 6 * 3600e3, arrivedAt: Date.now(), seq: 8, online: true });
  check('clock: one stale state among fresh ones is outvoted (the median holds)', Math.abs(P.clockOffset(c) - 6_000) < 100, String(P.clockOffset(c)));
  P.noteRttClock(c, { machineAt: 100_000, sentAt: 50_000, arrivedAt: 51_000 });
  check('clock: a round trip of this phone\'s own command wins (offset = Leeway\'s iat - middle of the trip)', P.clockOffset(c) === 49_500, String(P.clockOffset(c)));
  const d = P.newClock(); P.noteRttClock(d, { machineAt: 100_000, sentAt: 0, arrivedAt: 60_000 });
  check('clock: a round trip over 30 s is not a sample (a relay that held it)', d.rtt.length === 0 && P.clockOffset(d) === 0);
  const e = P.newClock(); for (let i = 1; i <= 3; i++) P.noteStateClock(e, { generatedAt: 30 * 86400e3, arrivedAt: 1, seq: i, online: true });
  check('clock: an offset over 7 days is never taken', P.clockOffset(e) === 0);
}
{
  // a phone 9 minutes behind Leeway: with the offset, a STOP's iat is on Leeway's clock (within 2 min skew, not expired)
  const lag = 9 * 60_000, now = Date.now();
  const c = P.newClock(); P.noteRttClock(c, { machineAt: now, sentAt: now - lag - 200, arrivedAt: now - lag + 200 });
  const st = await P.makeStop({ machine: parsedM.machine, device }, { seq: 9, iat: Date.now() - lag + P.clockOffset(c) });
  check('a STOP made with the offset carries Leeway\'s time (a phone 9 min behind is no longer refused as expired)', Math.abs(st.env.iat - Date.now()) < 5_000 && st.env.exp > Date.now());
}

/* ---------- PIN ---------- */
check('validPin: 6 to 12 digits', P.validPin('246810') && P.validPin('123456789012') && !P.validPin('12345') && !P.validPin('1234567890123') && !P.validPin('12a456'));
check('PIN stretching: PBKDF2-SHA-256 600 000', P.PBKDF2_ITER === 600_000);
const kA = P.b64u(await P.pinKeyOf('246810', device.id, device.pinSecret));
const kW = P.b64u(await P.pinKeyOf('２４６８１０', device.id, device.pinSecret)); // fullwidth digits from some keyboards
check('PIN key: NFKC, so fullwidth digits give the same key', kA === kW);
check('PIN key: bound to the device id', kA !== P.b64u(await P.pinKeyOf('246810', evil.id, device.pinSecret)));
check('PIN key: keyed by this phone\'s PIN secret (another secret, another key: no offline search without it)', kA !== P.b64u(await P.pinKeyOf('246810', device.id, evil.pinSecret)));
check('PIN key: refused without a PIN secret (a pairing from before exchange v3)', await throwsCode(() => P.pinKeyOf('246810', device.id, undefined), 'pin'));
check('PIN key: the one in the pair-confirm (not in the commitment or the reveal)', co.body.pinKey === kA);
check('the PIN secret cannot be exported (non-extractable)', device.pinSecret.extractable === false && await globalThis.crypto.subtle.exportKey('raw', device.pinSecret).then(() => false, () => true));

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
  const t = { pair, machine: parsedM.machine, device: dv, commit: cm.pending.commit, nm, nd: cm.pending.nd };
  check('wire.js: exchange v3 (PAIR_PV 3)', W.PAIR_PV === 3, String(W.PAIR_PV));
  check('wire.js: the same commitment', W.pairCommit({ pair, device: dv, nd: cm.pending.nd }) === cm.pending.commit);
  check('wire.js: the same confirmation code', W.pairCode(t) === rv.code);
  check('wire.js: the same terminal code (code2)', W.pairCode2(t) === code2);
  check('wire.js: the same confirmation HMAC', W.pairConfirm(t, code2) === co.body.confirm);
  check('wire.js: the same transcript', W.pairTranscript(t) === P.pairTranscript(parsedM, dv, nonces));
  check('wire.js: the phone\'s pair-commit, pair-reveal and pair-confirm pass its shape check', !W.shapeProblem(cm.env) && !W.shapeProblem(rv.env) && !W.shapeProblem(cf.env));
  check('wire.js: the same fingerprint format', W.fingerprint(machine.signPub) === fpM);
  let v1 = ''; try { W.parsePairing(v1str); } catch (e) { v1 = e.message; }
  check('wire.js: refuses a v1 string with the update words', /older Leeway/.test(v1));
  const xs = await globalThis.crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, true, ['sign']);
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', xs));
  check('wire.js: the same v3 PIN key (HMAC of the PIN secret over PBKDF2 600 000, NFKC too)', W.b64u(W.pinKeyOf('２４６８１０', device.id, raw)) === P.b64u(await P.pinKeyOf('246810', device.id, xs)));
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

/* ---------- p4 (hands-on review of console v2) as regression checks ---------- */
// a fake ctx.api: the relay as the phone sees it, serving `outbox` items and a state
const fakeApi = (box) => async (p) => {
  if (/\/state$/.test(p)) return { env: box.state ?? null, online: true, received_at: Date.now() };
  if (/\/outbox/.test(p)) { await new Promise((r) => setTimeout(r, 30)); const items = box.items.splice(0); return { items: items.map((env, i) => ({ cursor: `0.${++box.c}`, env })), cursor: `0.${box.c}`, online: true }; }
  if (/\/send$/.test(p)) return { cursor: '0.1' };
  return {};
};
const runLink = async (o, ms = 400) => { const l = createRelayLink(o); l.start(); await new Promise((r) => setTimeout(r, ms)); l.stop(); return l; };
{
  // A. phishing: an attacker's "Leeway" (its own keys in a startapp link) answers at once, with no terminal
  const M = await P.newKeys({ extractable: true });
  const ps = await P.parsePairing(P.pairingString({ pair: P.randomB64u(16), machine: M }));
  const dev = await P.newKeys(); dev.pinSecret = await P.newPinSecret();
  const c1 = await P.makeCommit(dev, ps, { label: 'iPhone' });
  const mo = await P.machineOpen(M, c1.env, { pair: ps.pair });
  const nmA = P.randomB64u(32);
  const nA = await P.seal(M, { id: dev.id, boxPub: dev.boxPub }, 'pair-nonce', { pv: 3, pair: ps.pair, commit: mo.body.commit, nm: nmA }, { seq: 1, exp: Date.now() + 600_000 });
  const rA = await P.makeReveal(dev, ps, c1.pending, await P.openNonce(ps, dev, nA, c1.pending));
  const seen = await P.machineOpen(M, rA.env, { pair: ps.pair, devices: new Map([[dev.id, { id: dev.id, signPub: dev.signPub, boxPub: dev.boxPub, label: c1.pending.label, commit: mo.body.commit }]]) });
  check('p4 A / F1: a phishing machine gets the reveal but no PIN key (nothing to search offline)', !('pinKey' in seen.body));
  // the attacker can compute its own code2 for this transcript, but the owner's terminal never shows it; any code the
  // owner reads in his real terminal (for another transcript) is refused by the phone
  const otherTerminal = await P.terminalCode(parsedM, committed, nonces);
  check('p4 A / F1: the code from the owner\'s real terminal does not let a phishing pairing go on', !(await P.terminalCodeOk(dev, ps, c1.pending, otherTerminal)));
  const recA = { machineId: ps.machine.id, machine: ps.machine, device: dev, mbox: 'm', seq: 2, lastStateSeq: 0, pv: 3, confirmed: false };
  const fakeState = await P.seal(M, { id: dev.id, boxPub: dev.boxPub }, 'state', { kind: 'state', generated_at: Date.now(), pending: [] }, { seq: 3, exp: Date.now() + 86_400_000 });
  const fakePair = await P.seal(M, { id: dev.id, boxPub: dev.boxPub }, 'result', { ref: rA.env.n, kind: 'pair', ok: true, code: 'ok', message: 'paired with laptop' }, { seq: 2, exp: Date.now() + 3600_000 });
  const got = [];
  await runLink({ api: fakeApi({ items: [fakePair], state: fakeState, c: 0 }), rec: recA, pairing: true, confirmN: () => null, onEnv: (m) => got.push(m), onRefused: (r) => got.push({ refused: r }) });
  check('p4 A / F1: during the pairing, a "paired" result that does not answer this phone\'s pair-confirm, and any state, are not taken', !got.some((m) => m.kind === 'result' || m.kind === 'state'), JSON.stringify(got.map((m) => m.kind ?? m.refused?.code)));
  const got2 = [];
  await runLink({ api: fakeApi({ items: [fakePair], state: fakeState, c: 0 }), rec: recA, onEnv: (m) => got2.push(m), onRefused: (r) => got2.push({ refused: r }) });
  check('p4 A / F1: a record whose pairing was not confirmed with the terminal\'s code never goes live (refused at start)', got2.length === 1 && got2[0].refused?.code === 'unconfirmed' && !got2.some((m) => m.kind));
  const stopA = await P.makeStop({ machine: ps.machine, device: dev }, { seq: 4 });
  const fakeStopOk = await P.seal(M, { id: dev.id, boxPub: dev.boxPub }, 'result', { ref: stopA.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped' }, { seq: 5, exp: Date.now() + 3600_000 });
  const got3 = [];
  await runLink({ api: fakeApi({ items: [fakeStopOk], c: 0 }), rec: recA, onEnv: (m) => got3.push(m), onRefused: () => {} });
  check('p4 A / F1: so a STOP is never "Confirmed" by that stranger (its results are never read)', !got3.some((m) => m.kind === 'result'));
  // the honest end: only the answer to this phone's own pair-confirm, from the machine of the pairing string, completes it
  const cA = await P.makeConfirm(dev, ps, c1.pending, { code2: await P.terminalCode(ps, { id: dev.id, signPub: dev.signPub, boxPub: dev.boxPub, label: c1.pending.label }, { commit: c1.pending.commit, nm: nmA, nd: c1.pending.nd }), pin: '246810', pinSecret: dev.pinSecret });
  const okPair = await P.seal(M, { id: dev.id, boxPub: dev.boxPub }, 'result', { ref: cA.n, kind: 'pair', ok: true, code: 'ok', message: 'paired' }, { seq: 6, exp: Date.now() + 3600_000 });
  const got4 = [];
  await runLink({ api: fakeApi({ items: [fakePair, okPair, okPair], c: 0 }), rec: recA, pairing: true, confirmN: () => cA.n, onEnv: (m) => got4.push(m), onRefused: () => {} });
  check('pairing: the answer to this phone\'s own pair-confirm is taken, once (the same result envelope again is not)', got4.length === 1 && got4[0].body.ref === cA.n);
}
{
  // B. a stale state: an older seq is refused; C. the clock offset learned from it alone is 0 (see clock checks above)
  const dev = await P.newKeys({ extractable: true }), mach = await P.newKeys({ extractable: true });
  const pr = { machine: { id: mach.id, signPub: mach.signPub, boxPub: mach.boxPub }, device: dev };
  const old = await P.seal(mach, { id: dev.id, boxPub: dev.boxPub }, 'state', { kind: 'state', generated_at: Date.now() - 6 * 3600e3 }, { seq: 9, iat: Date.now() - 6 * 3600e3, exp: Date.now() + 18 * 3600e3 });
  const ok = await P.openFromMachine(pr, old, { lastStateSeq: 9 });
  check('p4 B: an older state seq is refused as rollback', await throwsCode(() => P.openFromMachine(pr, old, { lastStateSeq: 10 }), 'rollback'));
  const c = P.newClock(); P.noteStateClock(c, { generatedAt: ok.body.generated_at, arrivedAt: Date.now(), seq: ok.seq, online: true });
  check('p4 C / F5: a 6 h old state served as "online" after a cold start does not move the offset (no STOP stamped 6 h back)', P.clockOffset(c) === 0);
}
{
  // D. keystore tampering: machine.signPub swapped, machine.id kept (F9)
  const dev = await P.newKeys({ extractable: true }), mach = await P.newKeys({ extractable: true }), ev = await P.newKeys({ extractable: true });
  const tampered = { machine: { id: mach.id, signPub: ev.signPub, boxPub: ev.boxPub }, device: dev };
  const forgedSt = await P.seal({ id: mach.id, sign: ev.sign }, { id: dev.id, boxPub: dev.boxPub }, 'state', { kind: 'state', generated_at: Date.now(), pending: [] }, { seq: 99 });
  check('p4 D / F9: openFromMachine refuses a pairing whose machine id is not the hash of its key', await throwsCode(() => P.openFromMachine(tampered, forgedSt), 'keystore'));
  const ks2 = memoryKeystore();
  dev.pinSecret = await P.newPinSecret();
  await ks2.put({ machineId: mach.id, machine: tampered.machine, device: dev, pv: 3, confirmed: true });
  const good = await P.newKeys({ extractable: true });
  await ks2.put({ machineId: good.id, machine: { id: good.id, signPub: good.signPub, boxPub: good.boxPub }, device: dev, pv: 3, confirmed: true });
  await ks2.put({ machineId: 'old-one', machine: { id: 'old-one', signPub: good.signPub, boxPub: good.boxPub }, device: dev });
  const ev2 = await P.newKeys({ extractable: true });
  await ks2.put({ machineId: ev2.id, machine: { id: ev2.id, signPub: ev2.signPub, boxPub: ev2.boxPub }, device: dev }); // a v2 record
  const lr = await loadRecords(ks2);
  check('F9: the keystore refuses a record whose ids are not its keys\' hashes, keeps a v2 record apart, uses a v3 one', lr.ok.length === 1 && lr.ok[0].machineId === good.id && lr.old.length === 1 && lr.old[0].machineId === ev2.id && lr.bad.length === 2, JSON.stringify({ ok: lr.ok.length, old: lr.old.length, bad: lr.bad.map((x) => x.problem) }));
}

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

/* ---------- hands-on review v3: several machines (N1), every pending request (N2), pairing waits (N3), names (N4), copy (N5) ---------- */
{
  const M = await import(pathToFileURL(path.join(dir, 'machines.js')).href);
  const a = { machineId: 'A', pairedAt: 1, activeAt: 50 }, b = { machineId: 'B', pairedAt: 2, activeAt: 90 }, c = { machineId: 'C', pairedAt: 3 };
  check('N1: the console shows the machine chosen last (activeAt, kept in IndexedDB), whatever the key order', M.pickActive([a, b, c]) === b && M.pickActive([c, b, a]) === b);
  check('N1: this session\'s choice comes first; without any choice, the machine paired last', M.pickActive([a, b], 'A') === a && M.pickActive([{ machineId: 'X', pairedAt: 1 }, c]) === c && M.pickActive([]) === null);
  // a new session: the session store is gone, the records come back from IndexedDB (here: a structured clone) in key order
  const reloaded = structuredClone([a, b, c]).sort((x, y) => (x.machineId < y.machineId ? -1 : 1));
  check('N1: the choice survives a new session (no session store, records reloaded in key order)', M.pickActive(reloaded, null)?.machineId === 'B');
  const t = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const xs = [{ id: 'a', value_usd: 5, created_at: t(1) }, { id: 'b', value_usd: null, created_at: t(1) }, { id: 'c', value_usd: 900, created_at: t(1) }, { id: 'd', value_usd: 5, created_at: t(9) }];
  check('N2: the inbox order matches Leeway\'s: unknown value, then the largest, then the oldest', M.sortPending(xs).map((x) => x.id).join('') === 'bcda');
  check('N2: the count is Leeway\'s pending_total (every pending request), never fewer than listed', M.pendingCount({ pending: [1, 2], pending_total: 57 }) === 57 && M.pendingCount({ pending: [1, 2, 3], pending_total: 1 }) === 3 && M.pendingCount({ pending: [1] }) === 1 && M.pendingCount(null) === 0);
  const sum = M.summaryOf([{ name: 'Studio laptop', pending: 0 }, { name: 'Office mini', pending: 2 }, { name: 'Rack', pending: 5 }], 123);
  check('N1/N2: Home\'s summary sums every machine and names the ones requests wait on (counts and names only)', sum.pending === 7 && sum.at === 123 && sum.machines.map((x) => `${x.name}:${x.pending}`).join(',') === 'Rack:5,Office mini:2' && Object.keys(sum).sort().join() === 'at,machines,pending');
  const feed = await import(pathToFileURL(path.resolve(dir, '../home/feed.js')).href);
  const ss = { v: JSON.stringify(sum), getItem() { return this.v; } };
  check('N1: Home\'s console card reads the sum and says which machines ("5 on Rack · 2 on Office mini")', feed.readConsoleSummary(ss, 124) === 7 && feed.readConsoleWhere(ss, 124) === '5 on Rack \u00b7 2 on Office mini');
  check('N1: an older summary without machines still gives the count (and no names)', feed.readConsoleSummary({ getItem: () => JSON.stringify({ pending: 3, at: 10 }) }, 11) === 3 && feed.readConsoleWhere({ getItem: () => JSON.stringify({ pending: 3, at: 10 }) }, 11) === null);
  const fp = await P.fingerprintOf(machine.signPub);
  check('N4: a machine goes by the label in its signed state, else the one kept with the pairing, else "Your Leeway"', M.machineName({ machineLabel: 'Old' }, { machine: { label: 'Studio laptop' } }) === 'Studio laptop' && M.machineName({ machineLabel: 'Office mini' }, null) === 'Office mini' && M.machineName({ machineLabel: '' }, null) === 'Your Leeway' && M.machineName({ machineFp: fp }, null, { many: true }) === `Leeway ${fp.slice(0, 5)}`);
  check('N5: the fingerprint shown is all 8 bytes (64 bits), as the terminal prints it', M.fpShort(fp) === fp && fp.split(':').length === 8 && M.fpShort(fp, 4).split(':').length === 4);
  check('N3: Leeway\'s nonce is waited for 2 minutes, its answer to the pair-confirm for 10', M.PAIR_NONCE_MS === 120_000 && M.PAIR_CONFIRM_MS === 600_000);
  const src = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
  check('N5: the code2 step says "Nobody will ever send you this code" and "Read it from your own terminal"', src.includes("'Nobody will ever send you this code'") && src.includes('Read it from your own terminal.'));
  check('N5: no screen cuts the machine fingerprint to 4 bytes any more', !/machineFp\)?\.split\(':'\)\.slice\(0, 4\)/.test(src));
  check('N4: the stored pairing keeps the machine\'s label from its signed state, and code2', /rec\.machineLabel = l/.test(src) && /rec\.code2 = /.test(src));
  // the paced watch of a machine not shown (N1): no long-poll, a pause after each poll, pace() and poke()
  const calls = [];
  const fakeApi = async (u) => { calls.push({ u, at: Date.now() }); return u.includes('/outbox') ? { items: [], cursor: '', state_at: null, online: true } : { env: null, received_at: null, online: true }; };
  const wrec = { mbox: 'W'.repeat(22), machine: parsedM.machine, device, pv: 3, confirmed: true };
  const wl = createRelayLink({ api: fakeApi, rec: wrec, waitS: 0, pauseMs: 400, onEnv: () => {}, onStatus: () => {} });
  wl.start();
  await new Promise((r) => setTimeout(r, 1000));
  const polls = calls.filter((x) => x.u.includes('/outbox'));
  check('N1: a watched machine is polled without a long-poll (wait=0) and paced (one poll per pause)', polls.length >= 2 && polls.length <= 4 && polls.every((x) => x.u.includes('wait=0')), `${polls.length} polls`);
  wl.pace({ pauseMs: 40 }); wl.poke();
  await new Promise((r) => setTimeout(r, 500));
  const polls2 = calls.filter((x) => x.u.includes('/outbox')).length - polls.length;
  check('N1: pace() asks sooner (a STOP waiting for its answer), poke() ends the pause', polls2 >= 5, `${polls2} more polls`);
  wl.stop();
}

/* plain English on the phone (polish wave): raw engine strings only behind Details */
check('plain: a setting name never shows in engine text, "console approval cap" reads "phone approval cap"', plainEngine('above the console approval cap of $50.00 (LEEWAY_CONSOLE_APPROVE_MAX_USD): approve it in your terminal') === 'above the phone approval cap of $50.00: approve it in your terminal');
check('plain: "Pay 4 USDC" and "Pay $4 USDC" read "Pay $4 (USDC)"; other tokens untouched', plainSummary('Pay 4 USDC to news.example for /a') === 'Pay $4 (USDC) to news.example for /a' && plainSummary('Pay $4 USDC') === 'Pay $4 (USDC)' && plainSummary('Pay 2 EURC to x') === 'Pay 2 EURC to x');
check('plain: the x402 pay-to tag reads "Paid on <network> to 0x12…ab"', plainOnchain('x402 exact on base-sepolia, pay-to 0x3c9b1e7d5a00000000000000000000000000aa11') === 'Paid on base-sepolia to 0x3c9b\u2026aa11');
check('plain: the live timeline has no session ids or tool names', plainLine('Paid news.example (session:S4F867DA2DCAF0B63)') === 'Paid news.example (from your budget session)' && plainLine('x402_pay https://news.example/feed?x=1') === 'API call to news.example' && plainLine('Paid a (approval:ABCDEF0123456789)') === 'Paid a (you approved it)');

check('plain: the offline preview\'s deny-only reason names no setting', !fs.readFileSync(path.join(dir, 'demo.js'), 'utf8').includes('(LEEWAY_'));

console.log(`\nconsole screen: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
