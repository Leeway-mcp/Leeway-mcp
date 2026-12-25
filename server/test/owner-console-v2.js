// Owner Console (preview) v2: pairing commit-then-reveal (red team RT-C9), deny-only by default, console approvals told in
// the Telegram owner chat. Offline: a loopback mock relay on 127.0.0.1, the WebCrypto phone (test/owner-console-phone.js),
// the Telegram mock (fixtures/tg-mock.mjs, fake token) and fixtures/fake-tty.mjs to drive `console pair` through pipes.
//
// RT-C9: in pairing v1 the pairing secret P travelled in the startapp link, so Telegram and (most likely) the relay knew
// it, and the relay could grind a device label until its 50-bit code collided with the phone's. In v2 the link carries
// only the pair id and the machine's public keys; the code comes from two nonces revealed in an order that leaves a man in
// the middle one blind 2^-50 guess per pairing. Section 3 shows it: the v1 grind succeeds every time against a 10-bit cut
// of the code, the same grind against v2 succeeds about as often as a blind guess.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-v2-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'), LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none',
  LEEWAY_CONSOLE_DIR: path.join(dir, 'console'), LEEWAY_CONSOLE: 'preview',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const approvals = await import('../src/approvals.js');
const wire = await import('../src/ownerconsole/wire.js');
const store = await import('../src/ownerconsole/store.js');
const core = await import('../src/ownerconsole/core.js');
const link = await import('../src/ownerconsole/link.js');
const pairui = await import('../src/ownerconsole/pairui.js');
const announce = await import('../src/ownerconsole/announce.js');
const { Phone, b64u: pb64u, pairAll } = await import('./owner-console-phone.js');
const SRC = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'index.js');
const FIX = path.join(path.dirname(SRC), '..', 'test', 'fixtures');

/* ---------- mock relay (PROTOCOL section 3; device side without Telegram) ---------- */
function mockRelay() {
  const pairs = new Map(), boxes = new Map();
  let cur = 0;
  const r = { dropOutbox: false };
  const box = (mbox) => { if (!boxes.has(mbox)) boxes.set(mbox, { inbox: [], outbox: [], state: null, tokenHash: null }); return boxes.get(mbox); };
  const hash = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const u = new URL(req.url, 'http://x');
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const p = u.pathname;
    const auth = (mbox) => { const b = boxes.get(mbox); return b && b.tokenHash === hash(String(req.headers.authorization ?? '').replace(/^Bearer /, '')); };
    if (req.method === 'POST' && p === '/console/v1/pair/open') { pairs.set(body.pair, { mbox: body.mbox, claimed: false }); box(body.mbox).tokenHash = body.tokenHash; return send(200, { ok: true }); }
    let m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)\/(inbox|state|outbox)$/.exec(p);
    if (m) {
      if (!auth(m[1])) return send(403, { error: 'token' });
      const b = box(m[1]);
      if (m[2] === 'inbox' && req.method === 'GET') {
        const after = Number(u.searchParams.get('after') ?? 0);
        const until = Date.now() + Math.min(Number(u.searchParams.get('wait') ?? 0), 1) * 1000;
        while (!b.inbox.some((x) => x.cursor > after) && Date.now() < until) await sleep(30);
        const items = b.inbox.filter((x) => x.cursor > after);
        return send(200, { items: items.map((x) => ({ cursor: String(x.cursor), env: x.env })), cursor: String(items.length ? items.at(-1).cursor : after) });
      }
      if (m[2] === 'state' && req.method === 'PUT') { b.state = body.env; return send(200, { ok: true }); }
      if (m[2] === 'outbox' && req.method === 'POST') { if (!r.dropOutbox || body.env?.kind !== 'result') b.outbox.push({ cursor: ++cur, env: body.env }); return send(200, { ok: true }); }
    }
    if (req.method === 'POST' && p === '/dev/pair/claim') { const pr = pairs.get(body.pair); if (!pr || pr.claimed) return send(409, { error: 'pair' }); pr.claimed = true; box(pr.mbox).inbox.push({ cursor: ++cur, env: body.env }); return send(200, { mbox: pr.mbox }); }
    m = /^\/dev\/m\/([A-Za-z0-9_-]+)\/(state|outbox|send)$/.exec(p);
    if (m) {
      const b = boxes.get(m[1]);
      if (!b) return send(404, { error: 'mbox' });
      if (m[2] === 'state') return send(200, { env: b.state });
      if (m[2] === 'outbox') return send(200, { items: b.outbox.map((x) => ({ cursor: String(x.cursor), env: x.env })) });
      if (m[2] === 'send') { b.inbox.push({ cursor: ++cur, env: body.env }); return send(200, { cursor: String(cur) }); }
    }
    send(404, { error: 'route' });
  });
  r.inject = (mbox, env) => box(mbox).inbox.push({ cursor: ++cur, env });
  r.listen = () => new Promise((ok) => srv.listen(0, '127.0.0.1', () => { r.url = `http://127.0.0.1:${srv.address().port}`; ok(r); }));
  r.close = () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); });
  return r;
}
const relay = await mockRelay().listen();
process.env.LEEWAY_CONSOLE_RELAY = `${relay.url}/console/v1`;
const H = { 'content-type': 'application/json', connection: 'close' };
const dev = {
  claim: async (pair, env) => (await fetch(`${relay.url}/dev/pair/claim`, { method: 'POST', body: JSON.stringify({ pair, env }), headers: H })).json(),
  send: async (mbox, env) => (await fetch(`${relay.url}/dev/m/${mbox}/send`, { method: 'POST', body: JSON.stringify({ env }), headers: H })).json(),
  state: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/state`, { headers: H })).json()).env,
  outbox: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/outbox`, { headers: H })).json()).items.map((x) => x.env),
};

const PASS = 'correct horse battery';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);

/* ---------- 1. the link carries only what is safe to show Telegram and the relay ---------- */
{
  process.env.LEEWAY_CONSOLE_APP_LINK = 'https://t.me/LeewayProBot/console';
  const o = await link.openPairing({ label: null });
  delete process.env.LEEWAY_CONSOLE_APP_LINK;
  const m = store.machine();
  const pend = store.readPending();
  const raw = Buffer.from(o.pairing.slice(4), 'base64url');
  check('pairing string: lc2_, 200 characters, Telegram start_param alphabet', /^lc2_[A-Za-z0-9_-]{196}$/.test(o.pairing) && o.pairing.length <= 512);
  check('pairing string: exactly version 2 | pair id | machine signing public key | machine box public key (no secret)', raw.equals(Buffer.concat([Buffer.from([2]), Buffer.from(pend.pair, 'base64url'), Buffer.from(m.signPub, 'base64url'), Buffer.from(m.boxPub, 'base64url')])));
  check('startapp link: the app link and the pairing string, nothing else', o.link === `https://t.me/LeewayProBot/console?startapp=${o.pairing}`);
  check('the open pairing on disk holds no pairing secret and no machine nonce (the nonce is drawn in memory after a commitment; pending record v3 since exchange v3)', pend.v === 3 && !('secret' in pend) && !('nm' in pend) && !JSON.stringify(pend).includes(m.signPriv));
  const qrText = pairui.pairingQr(o, { ansi: false });
  check('the terminal QR encodes the startapp link (the same safe payload)', qrText.length > 0 && pairui.pairingQr({ pairing: o.pairing, link: o.link }, { ansi: false }) === qrText);
  store.clearPending();
}

/* ---------- 2. old clients fail closed (version fields) ---------- */
{
  let v1msg = '';
  try { wire.parsePairing(`lc1_${randomBytes(163).toString('base64url')}`); } catch (e) { v1msg = e.message; }
  check('a v1 pairing string (old leeway-mcp) is refused by v2 with "update" words', /older Leeway \(pairing v1\)/.test(v1msg), v1msg);
  let v1phone = false;
  try { await (await Phone.create()).takePairing(`lc1_${randomBytes(163).toString('base64url')}`); } catch { v1phone = true; }
  check('a v2 phone refuses a v1 pairing string', v1phone);
  let badVer = '';
  try { wire.parsePairing(`lc2_${Buffer.concat([Buffer.from([3]), randomBytes(146)]).toString('base64url')}`); } catch (e) { badVer = e.message; }
  check('a pairing string with another version byte is refused', /unknown pairing string version/.test(badVer));
  // a v1 phone's hello (kind pair-hello) is an unknown kind: dropped by shape, the v2 pairing never completes with it
  const env = { ...(await (async () => { const o = await link.openPairing({ label: null, now: Date.now() - 10 * 60_000 + 2500 }); const ph = await Phone.create(); await ph.takePairing(o.pairing); const e = await ph.seal('pair-hello', { pair: ph.m.pair, signPub: ph.signPub, boxPub: ph.boxPub, label: 'old', pinKey: pb64u(new Uint8Array(32)) }); await dev.claim(ph.m.pair, e); return e; })()) };
  check('a v1 pair-hello envelope is an unknown kind on the wire (old phone -> new Leeway fails closed)', wire.shapeProblem(env) === 'unknown kind');
  let exp = '';
  try { await link.awaitHello({ waitS: 1 }); } catch (e) { exp = e.message; }
  check('...and the pairing expires instead of enrolling anything', /expired before the phone answered/.test(exp) && store.listDevices().length === 0, exp);
  check('a pair-commit or pair-reveal is never a command once paired (handleEnvelope drops it)', /not a command/.test(core.handleEnvelope({ ...env, kind: 'pair-commit' }, { mbox: 'x' }).drop ?? '') && /not a command/.test(core.handleEnvelope({ ...env, kind: 'pair-reveal' }, { mbox: 'x' }).drop ?? ''));
  store.clearPending();
}

/* ---------- 3. a relay that sees the whole startapp payload cannot pair its own key ---------- */
{
  // (a) it claims first with its own key and plays the protocol honestly for that key: the nonce is bound to ITS
  // commitment, so the owner's phone never gets a nonce and shows no code; a second commitment is not taken; a flood of
  // reveals that do not open the commitment is ignored (and does not hide the real one behind the 50-item batch)
  const phone = await Phone.create({ label: 'Owner phone' });
  const evil = await Phone.create({ label: 'Owner phone' }); // same label, its own keys
  const evil2 = await Phone.create({ label: 'other' });
  const o = await link.openPairing({ label: null });
  await phone.takePairing(o.pairing); await evil.takePairing(o.pairing); await evil2.takePairing(o.pairing);
  let committed = 0;
  const hp = link.awaitHello({ waitS: 1, onCommit: () => committed++ });
  hp.catch(() => {});
  await phone.commit(); // never reaches the machine: the relay drops it
  const { mbox } = await dev.claim(evil.m.pair, await evil.commit());
  relay.inject(mbox, await evil2.commit()); // a second commitment in the same pairing
  let nonce = null;
  for (let i = 0; i < 100 && !nonce; i++) { nonce = (await dev.outbox(mbox)).find((e) => e.kind === 'pair-nonce'); if (!nonce) await sleep(50); }
  await evil.takeNonce(nonce);
  check('one nonce, for the first commitment only; the second commitment is not taken', nonce?.to === evil.id && committed === 1);
  let phoneRefused = false;
  try { await phone.takeNonce(nonce); } catch { phoneRefused = true; }
  // the relay re-addresses the nonce to the phone: the machine signature breaks
  let readdressed = false;
  try { await phone.takeNonce({ ...nonce, to: phone.id }); } catch { readdressed = true; }
  check('the owner\'s phone refuses that nonce, also re-addressed to it (machine signature), and so shows no code', phoneRefused && readdressed);
  // the flood: 120 reveals signed by the committed key, each with another nd, then evil2's reveal, then the real one
  const realNd = evil.nd;
  for (let i = 0; i < 120; i++) { evil.nd = pb64u(randomBytes(32)); relay.inject(mbox, await evil.reveal()); }
  evil.nd = realNd;
  evil2.nm = 'x'; relay.inject(mbox, await evil2.reveal());
  relay.inject(mbox, await evil.reveal());
  const h = await hp;
  check('120 reveals that do not open the commitment and another device\'s reveal are ignored; only the committed nd counts', h.dev === evil.id && h.nd === realNd);
  const evilCode = await evil.code();
  check('the terminal\'s code for this hello is the relay device\'s code, which is not on the owner\'s phone', link.expectedCode(h) === evilCode);
  let threw = '';
  try { await link.completePairing(h, { code: 'ABCDE-FGHJK', signer }); } catch (e) { threw = e.message; }
  check('the owner types what he has (nothing, or a guess): refused, one try, nothing enrolled', /code does not match/.test(threw) && store.readPending() === null && store.listDevices().length === 0);

  // (b) "a lot of guessing inside the window", against the real check: thousands of reveals with fresh nonces for one accepted
  // commitment. The commitment opens for one nd only (SHA-256 binding); readReveal is the function awaitHello uses
  const GUESSES = 5000;
  const p = { v: 2, pair: phone.m.pair, machine: store.machine().id };
  const m = store.machine();
  const c = { dev: evil.id, signPub: evil.signPub, boxPub: evil.boxPub, phoneLabel: evil.label, commit: evil.commitment };
  let opened = 0;
  const t0 = Date.now();
  for (let i = 0; i < GUESSES; i++) {
    const nd = pb64u(randomBytes(32));
    if (wire.pairCommit({ pair: p.pair, device: { id: c.dev, signPub: c.signPub, boxPub: c.boxPub, label: c.phoneLabel }, nd }) === c.commit) opened++;
  }
  check(`${GUESSES} guessed nonces: none opens the commitment (the relay cannot change its nd after it saw the machine nonce)`, opened === 0, `${Date.now() - t0} ms`);
  evil.nd = realNd;
  const sealed = await evil.reveal();
  let ok = false;
  try { ok = link.readReveal(sealed, p, m, c).nd === realNd; } catch { ok = false; }
  evil.nd = pb64u(randomBytes(32));
  let bad = '';
  try { link.readReveal(await evil.reveal(), p, m, c); } catch (e) { bad = e.message; }
  check('readReveal: the committed nd opens it, any other is refused', ok && /does not open the commitment/.test(bad));

  // (c) the grind, with the code cut to its first 2 characters (10 bits) so that collisions can be counted
  const cut = (code) => code.slice(0, 2);
  const mk = () => ({ id: pb64u(randomBytes(16)).slice(0, 22), signPub: pb64u(randomBytes(65)), boxPub: pb64u(randomBytes(65)) });
  const mach = { id: m.id, signPub: m.signPub, boxPub: m.boxPub };
  // v1 (PROTOCOL v1 2.2 step 5, rebuilt here): code = HMAC(P, keys); the relay learned P from start_param
  const A32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const v1code = (P, pair, device) => { const h = createHmac('sha256', P).update(`leeway-console-pair-v1\0${wire.canon({ pair, machine: mach, device })}`).digest(); return [...h.subarray(0, 10)].map((x) => A32[x % 32]).join(''); };
  let v1wins = 0, v1tries = 0;
  for (let t = 0; t < 5; t++) {
    const P = randomBytes(16), pair = pb64u(randomBytes(16));
    const target = cut(v1code(P, pair, { ...mk(), label: 'Owner phone' }));
    const ek = mk();
    for (let i = 0; i < 50_000; i++) { v1tries++; if (cut(v1code(P, pair, { ...ek, label: `Owner phone ${i}` })) === target) { v1wins++; break; } }
  }
  check('v1 (P in the link): the relay grinds a label to the phone\'s 10-bit code cut in 5 of 5 pairings', v1wins === 5, `${v1tries} HMACs in all`);
  // v2: the relay must commit before the machine draws nm, and the phone commits before the relay (as machine) sends its
  // nonce. Best play: finish the phone side first (its code is then fixed), grind 1000 candidate nd against a GUESSED nm,
  // commit the best, then the machine draws the real nm. And the other order: commit to the machine first (nm known),
  // then grind the nonce it sends the phone against a GUESSED phone nd (the phone's nd is hidden in its commitment)
  const T = 200, G = 500;
  let winsA = 0, winsB = 0;
  for (let t = 0; t < T; t++) {
    const pair = pb64u(randomBytes(16));
    const ph = { ...mk(), label: 'Owner phone' }, ev = { ...mk(), label: 'Owner phone' }, fakeMach = mk();
    // order A
    {
      const ndP = pb64u(randomBytes(32)), nmFake = pb64u(randomBytes(32));
      const cP = wire.pairCommit({ pair, device: ph, nd: ndP });
      const target = cut(wire.pairCode({ pair, machine: fakeMach, device: ph, commit: cP, nm: nmFake, nd: ndP }));
      const nmGuess = pb64u(randomBytes(32));
      let pick = pb64u(randomBytes(32));
      for (let i = 0; i < G; i++) { const nd = pb64u(randomBytes(32)); const cE = wire.pairCommit({ pair, device: ev, nd }); if (cut(wire.pairCode({ pair, machine: mach, device: ev, commit: cE, nm: nmGuess, nd })) === target) { pick = nd; break; } }
      const cE = wire.pairCommit({ pair, device: ev, nd: pick });
      const nmReal = pb64u(randomBytes(32)); // drawn by the machine after the commitment
      if (cut(wire.pairCode({ pair, machine: mach, device: ev, commit: cE, nm: nmReal, nd: pick })) === target) winsA++;
    }
    // order B
    {
      const ndE = pb64u(randomBytes(32));
      const cE = wire.pairCommit({ pair, device: ev, nd: ndE });
      const nmReal = pb64u(randomBytes(32));
      const target = cut(wire.pairCode({ pair, machine: mach, device: ev, commit: cE, nm: nmReal, nd: ndE }));
      const ndP = pb64u(randomBytes(32));
      const cP = wire.pairCommit({ pair, device: ph, nd: ndP });
      const ndGuess = pb64u(randomBytes(32));
      let pick = pb64u(randomBytes(32));
      for (let i = 0; i < G; i++) { const nm = pb64u(randomBytes(32)); if (cut(wire.pairCode({ pair, machine: fakeMach, device: ph, commit: cP, nm, nd: ndGuess })) === target) { pick = nm; break; } }
      if (cut(wire.pairCode({ pair, machine: fakeMach, device: ph, commit: cP, nm: pick, nd: ndP })) === target) winsB++;
    }
  }
  // expected T/1024 = 0.2 per order; more than 5 would happen by chance less than once in a million runs
  check(`v2: the same grind (${G} candidates per pairing, ${T} pairings each way) wins no more than a blind guess (≈ ${(T / 1024).toFixed(1)} expected)`, winsA <= 5 && winsB <= 5, `${winsA} and ${winsB} wins`);
  // the WebCrypto phone and wire.js compute the same commitment and code
  const ph2 = await Phone.create({ label: 'cross check' });
  await ph2.takePairing(wire.pairingString({ pair: phone.m.pair, signPub: m.signPub, boxPub: m.boxPub }));
  await ph2.commit();
  ph2.nm = pb64u(randomBytes(32));
  const dv = { id: ph2.id, signPub: ph2.signPub, boxPub: ph2.boxPub, label: ph2.label };
  check('WebCrypto phone and wire.js agree on the commitment and the code', ph2.commitment === wire.pairCommit({ pair: ph2.m.pair, device: dv, nd: ph2.nd }) && (await ph2.code()) === wire.pairCode({ pair: ph2.m.pair, machine: mach, device: dv, commit: ph2.commitment, nm: ph2.nm, nd: ph2.nd }));
}

/* ---------- 4. a real pairing; a new pairing is deny-only by default ---------- */
const phone = await Phone.create({ label: 'Arthur iPhone', pin: '246810' });
async function pair(ph, opts = {}) {
  const { hello: h, rec, code } = await pairAll(link, ph, dev, signer, opts);
  return { h, rec, code };
}
const mkReq = (usd = 12, to = '0x1111111111111111111111111111111111111111') => {
  const params = { chain: 'base', to, valueWei: String(usd * 1000) + String(Math.random()).slice(2, 8) };
  const a = approvals.createApproval({ kind: 'tx', params, summary: `send $${usd} to ${to.slice(0, 8)}`, valueUsd: usd, reasons: ['above the per-transaction limit'], counterparty: to });
  policy.recordEvent('approval_requested', { approval: a.id, usd, counterparty: to, expiresAt: a.expires_at, reasons: ['above the per-transaction limit'] });
  return { a, params };
};
{
  const { rec, h, code } = await pair(phone);
  check('pairing v2 end to end: the code the phone shows is the terminal\'s, the device is enrolled', code === link.expectedCode(h, { pair: phone.m.pair }, store.machine()) && store.listDevices().some((d) => d.dev === phone.id && !d.problem));
  check('the pairing result reaches the phone (ref = its confirmation, exchange v3)', await (async () => { const out = await dev.outbox(phone.mbox); for (const e of out) { try { const b = await phone.open(e); if (b.kind === 'pair' && b.ok && b.ref === h.confirmN) return true; } catch { /* the nonce etc. */ } } return false; })());
  check('default rule: a pairing with no --approve is deny-only (signed into the enrollment)', rec.approve === 'deny-only' && rec.maxCents === null && store.approveSetting(store.storedDevices().find((x) => x.record.dev === phone.id)).mode === 'deny-only');
  const A = mkReq(5);
  const item = core.stateBody(phone.id).pending.find((x) => x.id === A.a.id);
  check('deny-only by default: the state says so and the item cannot be approved', core.stateBody(phone.id).console.mode === 'deny-only' && item && item.can_approve === false);
  const r = core.handleEnvelope(await phone.decision(item, 'approve'), { mbox: phone.mbox });
  check('deny-only by default: an approve from the phone is refused (code mode), nothing decided', r.reply?.code === 'mode' && approvals.getApproval(A.a.id).status === 'pending', r.reply?.message);
  const d = core.handleEnvelope(await phone.decision(item, 'deny'), { mbox: phone.mbox });
  check('deny-only by default: deny works', d.reply?.code === 'ok' && approvals.getApproval(A.a.id).status === 'denied');
}

/* ---------- 5. the rule a pairing signs: pairingRule / ruleText ---------- */
{
  const R = pairui.pairingRule;
  const throwsOn = (o) => { try { R(o); return false; } catch { return true; } };
  check('pairingRule: no flags = deny-only, whatever the environment allows', R({}).mode === 'deny-only' && R({ envRule: { mode: 'full', maxUsd: null } }).mode === 'deny-only');
  check('pairingRule: --approve full = full, no cap of its own; --max-usd 25 = $25; none = no cap', R({ approve: 'full' }).mode === 'full' && R({ approve: 'full' }).maxUsd === null && R({ approve: 'full', maxUsd: '25' }).maxUsd === 25 && R({ approve: 'full', maxUsd: 'none', envRule: { mode: 'full', maxUsd: 9 } }).maxUsd === null);
  check('pairingRule: with --approve full and no --max-usd, an environment cap is signed in (stricter only)', R({ approve: 'full', envRule: { mode: 'full', maxUsd: 9 } }).maxUsd === 9);
  check('pairingRule: --max-usd without --approve full, a bad mode or a bad amount is refused', throwsOn({ maxUsd: '10' }) && throwsOn({ approve: 'deny-only', maxUsd: '10' }) && throwsOn({ approve: 'yes' }) && throwsOn({ approve: 'full', maxUsd: '1e9' }) && throwsOn({ approve: 'full', maxUsd: '-1' }));
  check('ruleText: says deny-only and how to approve; says the cap; warns when the environment keeps it deny-only', /deny-only: the phone views, denies and STOPs; it never approves \(pass --approve full/.test(pairui.ruleText(R({}))) && /APPROVE held requests with its PIN, up to \$25 each/.test(pairui.ruleText(R({ approve: 'full', maxUsd: '25' }))) && /stays deny-only while that holds/.test(pairui.ruleText(R({ approve: 'full' }), { mode: 'deny-only' })));
  check('completePairing with no rule at all (library default) is deny-only', link.DEFAULT_RULE.mode === 'deny-only' && Object.isFrozen(link.DEFAULT_RULE));
}

/* ---------- 6. the CLI: `console pair` shows the rule before the passphrase prompt; --approve full --max-usd ---------- */
async function cliPair(args) {
  const ph = await Phone.create({ label: `cli ${args.length}`, pin: '246810' });
  const child = spawn(process.execPath, ['--import', `file:///${path.join(FIX, 'fake-tty.mjs').replace(/\\/g, '/')}`, SRC, 'console', 'pair', '--no-qr', ...args], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', out = '';
  child.stderr.on('data', (b) => { err += b; });
  child.stdout.on('data', (b) => { out += b; });
  const exited = new Promise((ok) => child.on('exit', (code) => ok(code)));
  const waitFor = async (re, ms = 30_000) => { const until = Date.now() + ms; while (!re.test(err) && Date.now() < until) await sleep(50); return re.test(err); };
  try {
    if (!(await waitFor(/lc2_[A-Za-z0-9_-]{196}/))) throw new Error(`no pairing string: ${err.slice(0, 300)}`);
    await ph.takePairing(/lc2_[A-Za-z0-9_-]{196}/.exec(err)[0]);
    const { mbox, code } = await ph.pairThrough(dev);
    ph.mbox = mbox;
    if (!(await waitFor(/Type the code your phone shows/))) throw new Error(`no code prompt: ${err.slice(-300)}`);
    child.stdin.write(`${code}\n`);
    // exchange v3: the terminal shows its own code; the owner types it into the phone, which confirms
    if (!(await waitFor(/Now type this code into your phone:\s+[A-Z2-9]{5}-[A-Z2-9]{5}/))) throw new Error(`no terminal code: ${err.slice(-300)}`);
    await ph.confirmThrough(dev, mbox, /Now type this code into your phone:\s+([A-Z2-9]{5}-[A-Z2-9]{5})/.exec(err)[1]);
    if (!(await waitFor(/Owner passphrase \(signs this device and its rule\)/))) throw new Error(`no passphrase prompt: ${err.slice(-300)}`);
    child.stdin.end(`${PASS}\n`);
    const code2 = await Promise.race([exited, sleep(60_000).then(() => 'timeout')]);
    return { ph, err, out, code: code2 };
  } finally { if (child.exitCode == null) child.kill(); }
}
{
  const r = await cliPair([]);
  const iRule = r.err.indexOf('This device: deny-only'), iPass = r.err.indexOf('Owner passphrase (signs this device and its rule)');
  check('CLI console pair: the rule is shown at the start and again before the passphrase prompt (deny-only by default)', /^This pairing: deny-only: the phone views, denies and STOPs/m.test(r.err) && iRule >= 0 && iPass > iRule, r.err.slice(0, 200));
  check('CLI console pair: "Paired" says deny, not approve; the record is deny-only', r.code === 0 && /It can deny \(not approve: deny-only\) held requests/.test(r.out) && store.storedDevices().find((x) => x.record.dev === r.ph.id)?.record.approve === 'deny-only', `exit ${r.code} ${r.out.slice(0, 160)}`);
  const f = await cliPair(['--approve', 'full', '--max-usd', '25']);
  check('CLI console pair --approve full --max-usd 25: shown before the passphrase, signed into the record', f.code === 0 && /This device: the phone may APPROVE held requests with its PIN, up to \$25 each/.test(f.err) && f.err.indexOf('up to $25 each') < f.err.indexOf('Owner passphrase (signs') && ((x) => x?.approve === 'full' && x?.maxCents === 2500)(store.storedDevices().find((x) => x.record.dev === f.ph.id)?.record), `exit ${f.code}`);
  const { spawnSync } = await import('node:child_process');
  const bad = spawnSync(process.execPath, ['--import', `file:///${path.join(FIX, 'fake-tty.mjs').replace(/\\/g, '/')}`, SRC, 'console', 'pair', '--max-usd', '10'], { env: { ...process.env }, encoding: 'utf8', timeout: 60_000, input: '' });
  check('CLI console pair --max-usd without --approve full: refused before any pairing opens', bad.status === 1 && /--max-usd goes with --approve full/.test(bad.stderr) && store.readPending() === null, bad.stderr.slice(0, 160));
  // the phone kept from the full pairing, for section 7
  globalThis.fullPhone = f.ph;
}

/* ---------- 7. console approvals are told in the Telegram owner chat (not through the relay) ---------- */
{
  // the announcement text itself: escaped, says how to undo
  const msg = announce.approveMessage({ id: 'ABCDEF0123456789', summary: 'pay <b>x</b> & co', usd: 12, useBy: '2026-12-24T10:15:00.000Z', device: 'Arthur <iPhone>', dev: 'devidxxxxxxxxxxxxxxxxx' });
  check('approval message: HTML-escaped, names the request, value, device, use-by, and the revoke/stop commands', /approved from the Owner Console/.test(msg.html) && msg.html.includes('pay &lt;b&gt;x&lt;/b&gt; &amp; co') && msg.html.includes('$12.00') && msg.html.includes('Arthur &lt;iPhone&gt;') && msg.html.includes('10:15 UTC') && msg.html.includes('console revoke devidxxx') && msg.webhook.type === 'console_approval');
  const told = [];
  const hooks = announce.consoleAnnouncers((m) => { told.push(m); return Promise.reject(new Error('channel down')); });
  hooks.onApprove({ id: 'X', summary: 's', usd: null, device: 'd', dev: 'y' }); hooks.onStop({ device: 'd', seq: 3 });
  check('consoleAnnouncers: approvals and stops reach notify; a failing channel never throws', told.length === 2 && /Leeway · stop/.test(told[1].html) && /no known value/.test(told[0].html));

  // end to end: `leeway-mcp console run` with a fake bot token and the Telegram mock; the phone approves through the relay
  const ph = globalThis.fullPhone;
  // only this phone may act now (the others: revoked), so the link polls one mailbox
  for (const d of store.listDevices()) if (d.dev !== ph.id && !d.problem) core.revokeDevice(d.dev, 'test');
  const tgState = path.join(dir, 'tg.json');
  fs.writeFileSync(tgState, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [] }));
  const env = { ...process.env, LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-fake-token-not-real', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: tgState };
  const child = spawn(process.execPath, ['--import', `file:///${path.join(FIX, 'tg-mock-loopback.mjs').replace(/\\/g, '/')}`, SRC, 'console', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let clog = '';
  child.stderr.on('data', (b) => { clog += b; }); child.stdout.on('data', (b) => { clog += b; });
  const sent = () => { try { return Object.values(JSON.parse(fs.readFileSync(tgState, 'utf8')).messages ?? {}).map((x) => String(x.text)); } catch { return []; } };
  try {
    const A = mkReq(12);
    let st = null;
    for (let i = 0; i < 150 && !st?.pending?.some((x) => x.id === A.a.id); i++) { await sleep(100); try { st = await ph.open(await dev.state(ph.mbox)); } catch { /* not yet */ } }
    const item = st?.pending?.find((x) => x.id === A.a.id);
    check('e2e (console run): the phone sees the request, approvable under the signed full/$25 rule', item?.can_approve === true, clog.slice(-200));
    // the relay hides every answer from the phone (it drops results): the Telegram message still comes, from the machine
    relay.dropOutbox = true;
    await dev.send(ph.mbox, await ph.decision(item, 'approve'));
    let msgs = [];
    for (let i = 0; i < 150 && !msgs.some((t) => t.includes(A.a.id)); i++) { await sleep(100); msgs = sent(); }
    const m = msgs.find((t) => t.includes(A.a.id)) ?? '';
    check('e2e: the console approval is told in the Telegram owner chat (fake token, mock), although the relay dropped the phone\'s answer', approvals.getApproval(A.a.id).status === 'approved' && /approved from the Owner Console/.test(m) && /\$12\.00/.test(m) && m.includes(ph.label), m.slice(0, 200) || clog.slice(-200));
    relay.dropOutbox = false;
    const B = mkReq(3);
    for (let i = 0; i < 150 && !st?.pending?.some((x) => x.id === B.a.id); i++) { await sleep(100); try { st = await ph.open(await dev.state(ph.mbox)); } catch { /* not yet */ } }
    const itemB = st?.pending?.find((x) => x.id === B.a.id);
    if (itemB) await dev.send(ph.mbox, await ph.decision(itemB, 'deny'));
    for (let i = 0; i < 100 && approvals.getApproval(B.a.id).status === 'pending'; i++) await sleep(100);
    await sleep(500);
    check('e2e: a deny is not announced (it only takes power away)', approvals.getApproval(B.a.id).status === 'denied' && !sent().some((t) => t.includes(B.a.id)));
    await dev.send(ph.mbox, await ph.stop('test'));
    for (let i = 0; i < 100 && !sent().some((t) => /Spending STOPPED from the Owner Console/.test(t)); i++) await sleep(100);
    check('e2e: a STOP is still told (same path)', sent().some((t) => /Spending STOPPED from the Owner Console/.test(t)) && Boolean(policy.spendStop()));
    const tg = JSON.parse(fs.readFileSync(tgState, 'utf8'));
    check('e2e: every Telegram call went to the mock with the fake token, to the owner chat', tg.calls.filter((c) => c.method === 'sendMessage').every((c) => String(c.body.chat_id) === '4242'));
  } finally { child.kill(); fs.writeFileSync(path.join(os.tmpdir(), 'owner-console-v2-console-run.log'), clog); }
  await new Promise((ok) => (child.exitCode != null ? ok() : child.on('exit', ok)));
}

await relay.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
