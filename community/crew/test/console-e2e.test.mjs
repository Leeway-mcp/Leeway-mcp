// Owner Console end to end (offline): a mock Leeway <-> the relay (lib/miniapp/console-relay.mjs, mounted through
// server.mjs withConsoleRelay in front of createCrewApi, over real HTTP) <-> the phone's own code (site/app/screens/console/protocol.js + link.js,
// WebCrypto only). The mock Leeway is built on console-core's wire.js (server/src/ownerconsole/wire.js) when it is in
// this checkout, or at LEEWAY_CONSOLE_WIRE; else on the phone file's machine-side helpers (the run says which).
// Covers: pairing string v2 and exchange v3 (string without a secret, commit, the machine nonce, reveal with no secret,
// the phone's code, the terminal's code2 typed into the phone, pair-confirm with the PIN key, the result answering it +
// first state; a relay that claims first with its own key), a decision with the
// PIN, a wrong PIN, a replayed decision, a changed request, STOP past a full inbox, and a hostile relay: a state from
// another key, an older state (rollback), swapped machine keys in the pairing string (code mismatch).
// Run: node crew/test/console-e2e.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConsoleRelay } from '../lib/miniapp/console-relay.mjs';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); if (ok) passed++; else failed++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-console-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the phone's files as ES modules on any Node (site/ has no package.json)
const phoneDir = path.join(tmp, 'phone');
fs.mkdirSync(phoneDir);
fs.writeFileSync(path.join(phoneDir, 'package.json'), '{"type":"module"}\n');
for (const f of ['protocol.js', 'link.js']) fs.copyFileSync(path.join(repo, 'site/app/screens/console', f), path.join(phoneDir, f));
const P = await import(pathToFileURL(path.join(phoneDir, 'protocol.js')).href);
const { createRelayLink } = await import(pathToFileURL(path.join(phoneDir, 'link.js')).href);

const wirePath = [process.env.LEEWAY_CONSOLE_WIRE, path.join(repo, 'server/src/ownerconsole/wire.js')].find((x) => x && fs.existsSync(x));
const W = wirePath ? await import(pathToFileURL(wirePath).href) : null;
console.log(`mock Leeway on ${W ? `console-core's wire.js (${path.relative(repo, wirePath) || wirePath})` : 'the phone file\'s machine helpers (wire.js not in this checkout)'}`);

// ---- the relay, mounted the way the crew service mounts it ------------------------------------------------------
const relay = createConsoleRelay({ authUser: (req) => { const m = /^Bearer dev-(\d+)$/.exec(String(req.headers.authorization || '')); return m ? { userId: m[1] } : null; }, file: null, log: () => {}, allowedOrigin: () => false });
let handler = (req, res) => relay.handle(req, res).then((done) => { if (!done) { res.writeHead(404); res.end(); } });
let mounted = 'direct';
try {
  const { createCrewApi, withConsoleRelay } = await import('../server.mjs');
  const api = createCrewApi({ store: {}, cfg: {}, linker: {}, log: () => {} });
  handler = withConsoleRelay(relay, (req, res) => api.handle(req, res));
  mounted = 'server.mjs';
  const s2 = http.createServer(withConsoleRelay(null, (req, res) => api.handle(req, res))); await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const r = await fetch(`http://127.0.0.1:${s2.address().port}/app-api/console/health`);
  check('server.mjs without a relay: /app-api/console/* is 404', r.status === 404);
  s2.close();
} catch (e) { console.log(`(server.mjs not loadable here: ${String(e.message).slice(0, 80)}; the relay is mounted directly)`); }
const server = http.createServer((req, res) => handler(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
check(`relay reachable through ${mounted}`, (await fetch(`${base}/app-api/console/health`)).status === 200);

// the phone's ctx.api (CONTRACT.md): JSON in and out, throws {code, message, status}
const phoneApi = (user) => async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${base}/app-api${p}`, { method, headers: { authorization: `Bearer dev-${user}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(j?.message || `HTTP ${res.status}`), { code: j?.error, status: res.status });
  return j;
};
const relayCall = async (method, p, { token, body } = {}) => {
  const res = await fetch(`${base}/app-api/console/v1${p}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, ...(body != null && { body: JSON.stringify(body) }) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${j?.error}`), { status: res.status });
  return j;
};

// ---- a mock Leeway -----------------------------------------------------------------------------------------------
async function mockLeeway(label = 'Laptop') {
  const b64 = (n) => crypto.randomBytes(n).toString('base64url');
  let me, sealTo, openFrom, verifyDecision, verifyStop;
  if (W) {
    const sign = W.newKeyPair(), box = W.newKeyPair();
    const signPub = W.b64u(W.rawPublic(sign.publicKey)), boxPub = W.b64u(W.rawPublic(box.publicKey));
    me = { id: W.idOf(signPub), signPub, boxPub, label };
    sealTo = async (dev, kind, body, seq) => W.seal({ kind, from: me.id, to: dev.id, seq, body, signPriv: sign.privateKey, toBoxPub: dev.boxPub, ttlMs: kind === 'state' ? W.NOTE_MAX_MS : 3_600_000 });
    openFrom = async (env, dev) => {
      const bad = W.shapeProblem(env); if (bad) throw new Error(`shape: ${bad}`);
      if (env.kind === 'pair-commit') { const body = W.openBody(env, box.privateKey); if (body.pv !== 3 || W.idOf(body.signPub) !== env.from || !W.envelopeSigned(env, W.publicFromB64u(body.signPub))) throw new Error('bad commitment'); return body; }
      if (env.kind === 'pair-reveal') { if (!dev || env.from !== dev.id || !W.envelopeSigned(env, W.publicFromB64u(dev.signPub))) throw new Error('not the committed device'); const body = W.openBody(env, box.privateKey); if (body.pv !== 3 || 'pinKey' in body || body.commit !== dev.commit || W.pairCommit({ pair: pairing.pair, device: dev, nd: body.nd }) !== dev.commit) throw new Error('the reveal does not open the commitment'); return body; }
      if (env.kind === 'pair-confirm') { if (!dev || env.from !== dev.id || !W.envelopeSigned(env, W.publicFromB64u(dev.signPub))) throw new Error('not the committed device'); const body = W.openBody(env, box.privateKey); if (body.pv !== 3 || body.commit !== dev.commit) throw new Error('not for this pairing'); return body; }
      if (!W.envelopeSigned(env, W.publicFromB64u(dev.signPub))) throw new Error('bad-signature');
      if (W.freshnessProblem(env)) throw new Error('expired');
      return W.openBody(env, box.privateKey);
    };
    verifyDecision = (dev, env, body) => {
      const p = body.d;
      const signed = W.decisionPayloadOf({ machine: me.id, dev: env.from, approval: p.approval, decision: p.decision, paramsHash: p.paramsHash, c: p.c, useBy: p.useBy, n: env.n, iat: env.iat, exp: env.exp });
      if (!W.verifyWith(W.publicFromB64u(dev.signPub), 'decision', signed, body.s)) return 'bad-signature';
      if (p.decision === 'approve' && !W.pinOk(Buffer.from(dev.pinKey, 'base64url'), signed, body.pin)) return 'pin';
      return 'ok';
    };
    verifyStop = (dev, env, body) => (W.verifyWith(W.publicFromB64u(dev.signPub), 'stop', W.stopPayloadOf({ machine: me.id, dev: env.from, reason: body.d?.reason || '', n: env.n, iat: env.iat, exp: env.exp }), body.s) ? 'ok' : 'bad-signature');
  } else {
    const k = await P.newKeys({ extractable: true });
    me = { id: k.id, signPub: k.signPub, boxPub: k.boxPub, label };
    sealTo = (dev, kind, body, seq) => P.seal(k, dev, kind, body, { seq, exp: Date.now() + (kind === 'state' ? 86_400_000 : 3_600_000) });
    openFrom = async (env, dev) => (await P.machineOpen(k, env, { devices: dev ? new Map([[dev.id, dev]]) : new Map(), pair: env.kind.startsWith('pair-') ? pairing.pair : null })).body;
    verifyDecision = (dev, env, body) => P.machineCheckDecision(dev, env, body);
    verifyStop = (dev, env, body) => P.machineCheckStop(dev, env, body);
  }
  const pairing = { pair: b64(16), mbox: b64(16), tok: b64(32) };
  await relayCall('POST', '/pair/open', { body: { pair: pairing.pair, mbox: pairing.mbox, tokenHash: crypto.createHash('sha256').update(pairing.tok, 'utf8').digest('hex'), exp: Date.now() + 9 * 60_000 } });
  const string = W ? W.pairingString({ pair: pairing.pair, signPub: me.signPub, boxPub: me.boxPub }) : P.pairingString({ pair: pairing.pair, machine: me });
  let seq = 0, cursor = null, dev = null;
  const seen = new Set();
  const approvals = new Map([['A1B2C3D4E5F60718', { id: 'A1B2C3D4E5F60718', kind: 'x402', chain: 'base', summary: 'Pay 12.00 USDC to data.example', value_usd: 12, counterparty: 'data.example', reasons: ['above the per-payment limit'], details: null, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 15 * 60_000).toISOString(), params_hash: 'ab'.repeat(32), c: 'cd'.repeat(16), can_approve: true, why_not: null, status: 'pending' }]]);
  let stop = null;
  const state = () => ({ kind: 'state', generated_at: Date.now(), machine: { id: me.id, label }, console: { mode: 'full', approve_max_usd: null, use_min: 15, device: { id: dev?.id, label: dev?.label }, pin_tries_left: 5 }, stop, ledger: { ok: true, entries: 42, error: null }, trust: { label: 'confirmed', probation: false }, today: { spent_usd: 3, left_usd: 47, daily_limit_usd: 50, per_tx_limit_usd: 10, count: 1 }, sessions: [], pending: [...approvals.values()].filter((a) => a.status === 'pending'), recent: [] });
  const inbox = async (wait = 0) => { const r = await relayCall('GET', `/m/${pairing.mbox}/inbox?wait=${wait}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`, { token: pairing.tok }); if (typeof r.cursor === 'string') cursor = r.cursor; return r.items.map((x) => x.env); };
  const reply = async (body) => relayCall('POST', `/m/${pairing.mbox}/outbox`, { token: pairing.tok, body: { env: await sealTo(dev, 'result', body, ++seq) } });
  const pushState = async () => relayCall('PUT', `/m/${pairing.mbox}/state`, { token: pairing.tok, body: { env: await sealTo(dev, 'state', state(), ++seq) } });
  return {
    me, string, pairing, approvals,
    get dev() { return dev; }, get stop() { return stop; },
    sealTo, pushState, inbox, reply, seq: () => seq, setSeq: (s) => { seq = s; },
    /** exchange v3, the machine side: the first commitment, then the nonce for it, then the reveal that opens it -> {env (the reveal), device, code, code2, t} */
    async hello() {
      let c = null, nm = null;
      for (let i = 0; i < 40; i++) {
        for (const env of await inbox(1)) {
          if (!c && env.kind === 'pair-commit') {
            let body; try { body = await openFrom(env); } catch { continue; }
            if (body.pair !== pairing.pair) continue;
            c = { id: env.from, signPub: body.signPub, boxPub: body.boxPub, label: body.label, commit: body.commit };
            nm = b64(32);
            await relayCall('POST', `/m/${pairing.mbox}/outbox`, { token: pairing.tok, body: { env: await sealTo(c, 'pair-nonce', { pv: 3, pair: pairing.pair, commit: c.commit, nm }, ++seq) } });
            continue;
          }
          if (c && env.kind === 'pair-reveal') {
            let body; try { body = await openFrom(env, c); } catch { continue; }
            const device = { id: c.id, signPub: c.signPub, boxPub: c.boxPub, label: c.label };
            const t = { pair: pairing.pair, machine: me, device, commit: c.commit, nm, nd: body.nd };
            const code = W ? W.pairCode(t) : await P.confirmationCode({ pair: pairing.pair, machine: me }, device, t);
            // the terminal shows code2 only after the owner typed the phone's code (here: the test is the owner)
            const code2 = W ? W.pairCode2(t) : await P.terminalCode({ pair: pairing.pair, machine: me }, device, t);
            return { env, device, code, code2, t, commitDev: c, noPinKey: !('pinKey' in body) };
          }
        }
      }
      throw new Error('no commitment and reveal');
    },
    /** exchange v3 step 6: the phone's pair-confirm, its HMAC of code2 checked -> {pinKey, n} */
    async confirm(h) {
      for (let i = 0; i < 40; i++) {
        for (const env of await inbox(1)) {
          if (env.kind !== 'pair-confirm') continue;
          let body; try { body = await openFrom(env, h.commitDev); } catch { continue; }
          const want = W ? W.pairConfirm(h.t, h.code2) : await P.confirmTag(h.code2, P.pairTranscript({ pair: pairing.pair, machine: me }, h.device, h.t));
          if (body.confirm !== want) continue;
          return { pinKey: body.pinKey, n: env.n };
        }
      }
      throw new Error('no pair-confirm');
    },
    async enroll(h, cf) { dev = { ...h.device, pinKey: cf.pinKey }; await reply({ ref: cf.n, kind: 'pair', ok: true, code: 'ok', message: `paired with ${label}` }); await pushState(); },
    /** handles every command waiting; -> the replies sent */
    async work() {
      const out = [];
      const envs = (await inbox(0)).sort((x, y) => (y.kind === 'stop') - (x.kind === 'stop'));
      for (const env of envs) {
        let body, r;
        try { body = await openFrom(env, dev); } catch (e) { out.push({ dropped: e.message }); continue; }
        if (seen.has(env.n)) r = { ref: env.n, kind: env.kind, ok: false, code: 'replay', message: 'already received' };
        else {
          seen.add(env.n);
          if (env.kind === 'stop') { const v = await verifyStop(dev, env, body); r = v === 'ok' ? (stop = { since: new Date().toISOString(), by: `console:${env.from.slice(0, 8)}`, reason: body.d.reason || null, until: null, count: 1 }, { ref: env.n, kind: 'stop', ok: true, code: 'ok', message: 'spending is stopped', stop: { seq: 43, since: stop.since } }) : { ref: env.n, kind: 'stop', ok: false, code: v, message: v }; }
          else if (env.kind === 'ping') r = { ref: env.n, kind: 'ping', ok: true, code: 'ok', message: 'pong' };
          else {
            const a = approvals.get(body.d.approval);
            const v = await verifyDecision(dev, env, body);
            if (!a) r = { ref: env.n, kind: 'decision', ok: false, code: 'not-found', message: 'no such request' };
            else if (a.status !== 'pending') r = { ref: env.n, kind: 'decision', ok: false, code: 'not-pending', message: `already ${a.status}`, approval: { id: a.id, status: a.status } };
            else if (v !== 'ok') r = { ref: env.n, kind: 'decision', ok: false, code: v, message: v };
            else if (body.d.paramsHash !== a.params_hash || body.d.c !== a.c) r = { ref: env.n, kind: 'decision', ok: false, code: 'changed', message: 'changed' };
            else { a.status = body.d.decision === 'approve' ? 'approved' : 'denied'; r = { ref: env.n, kind: 'decision', ok: true, code: 'ok', message: a.status, approval: { id: a.id, status: a.status } }; }
          }
        }
        await reply(r); out.push(r);
      }
      if (out.length) await pushState();
      return out;
    },
  };
}

// ---- pairing ------------------------------------------------------------------------------------------------------
const L = await mockLeeway('Studio laptop');
check('the pairing string is lc2_ and 200 characters (no secret in it)', L.string.startsWith('lc2_') && L.string.length === 200);
const parsed = await P.parsePairing(`https://t.me/LeewayProBot/app?startapp=${L.string}`);
check('the phone parses it (also out of a t.me link) and learns the machine id', parsed && parsed.machine.id === L.me.id && parsed.pair === L.pairing.pair);
const device = await P.newKeys({ extractable: false });
device.pinSecret = await P.newPinSecret();
const PIN = '482913';
const machineSide = L.hello();
machineSide.catch(() => {});
const cm = await P.makeCommit(device, parsed, { label: 'Ada’s phone 📱' });
const claim = await phoneApi('1001')('/console/pair/claim', { method: 'POST', body: { pair: parsed.pair, env: cm.env } });
check('claim (with the commitment) returns the mailbox the machine opened', claim.mbox === L.pairing.mbox);
let nm = null;
for (let i = 0; i < 100 && !nm; i++) {
  const ob = await phoneApi('1001')(`/console/m/${claim.mbox}/outbox`);
  for (const it of ob.items) { if (it.env.kind === 'pair-nonce') { try { nm = await P.openNonce(parsed, device, it.env, cm.pending); } catch { /* not ours */ } } }
  if (!nm) await sleep(50);
}
check('the machine answers the commitment with its nonce, signed and for this commitment', typeof nm === 'string');
const reveal = await P.makeReveal(device, parsed, cm.pending, nm);
await phoneApi('1001')(`/console/m/${claim.mbox}/send`, { method: 'POST', body: { env: reveal.env } });
const h = await machineSide;
check('the machine reads the reveal (it opens the commitment of the device id = hash of its key)', h.device.id === device.id && h.device.label === "Ada's phone");
check('both sides compute the same confirmation code (what the owner types)', h.code === reveal.code, `${h.code} vs ${reveal.code}`);
check('the reveal carries no PIN key (exchange v3: nothing secret before both codes)', h.noPinKey);
check('the phone refuses its own code (or any but the terminal\'s) as the terminal\'s code', !(await P.terminalCodeOk(device, parsed, cm.pending, reveal.code)));
check('the phone recognises the terminal\'s code2', await P.terminalCodeOk(device, parsed, cm.pending, h.code2));
const machineConfirm = L.confirm(h);
machineConfirm.catch(() => {});
const cf = await P.makeConfirm(device, parsed, cm.pending, { code2: h.code2, pin: PIN, pinSecret: device.pinSecret });
await phoneApi('1001')(`/console/m/${claim.mbox}/send`, { method: 'POST', body: { env: cf.env } });
const cfm = await machineConfirm;
check('the machine reads the pair-confirm (its HMAC of code2) and the PIN key (32 bytes, keyed by the phone\'s secret)', cfm.n === cf.n && Buffer.from(cfm.pinKey, 'base64url').length === 32);
const hello = { label: cm.pending.label };

// MITM: a relay (or Telegram) that swaps the machine keys in the pairing string plays the machine to the phone and the
// phone to the machine; the nonces are fixed in turn, so the two codes differ (the owner sees it)
{
  const evil = await P.newKeys({ extractable: true });
  const swapped = await P.parsePairing(P.pairingString({ pair: parsed.pair, machine: evil }));
  const d2 = await P.newKeys();
  const c2 = await P.makeCommit(d2, swapped, { label: 'x' });
  const nmE = P.randomB64u(32);
  const phoneCode = (await P.makeReveal(d2, swapped, c2.pending, nmE)).code;
  const evilDev = await P.newKeys({ extractable: true });
  const ce = await P.makeCommit(evilDev, parsed, { label: 'x' });
  const machineSees = await P.confirmationCode(parsed, { id: evilDev.id, signPub: evilDev.signPub, boxPub: evilDev.boxPub, label: 'x' }, { commit: ce.pending.commit, nm: P.randomB64u(32), nd: ce.pending.nd });
  check('swapped machine keys in the pairing string: the codes differ (the owner sees it)', phoneCode !== machineSees);
}
// a relay that saw the startapp link claims first with its own key: the owner's phone cannot claim (and would get no nonce)
{
  const L2 = await mockLeeway('Other laptop');
  const p2 = await P.parsePairing(L2.string);
  const attacker = await P.newKeys();
  const first = await phoneApi('3003')('/console/pair/claim', { method: 'POST', body: { pair: p2.pair, env: (await P.makeCommit(attacker, p2, { label: 'phone' })).env } });
  let late = null; try { await phoneApi('1001')('/console/pair/claim', { method: 'POST', body: { pair: p2.pair, env: (await P.makeCommit(await P.newKeys(), p2, { label: 'phone' })).env } }); } catch (e) { late = e.code; }
  // the relay forgets a pairing once claimed, so the late phone hears pair_unknown ("unknown or expired: pair again")
  check('a pairing claimed first by someone who saw the link: the owner\'s phone cannot claim it (told to pair again)', first.mbox === L2.pairing.mbox && (late === 'pair_unknown' || late === 'pair_claimed'), String(late));
  let v1 = null; try { await phoneApi('1001')('/console/pair/claim', { method: 'POST', body: { pair: (await P.parsePairing((await mockLeeway('v1')).string)).pair, env: { ...cm.env, kind: 'pair-hello' } } }); } catch (e) { v1 = e.status; }
  check('a v1 pair-hello (old Mini App) is refused by the relay (400): old clients fail closed', v1 === 400, String(v1));
}

const rec = { machineId: parsed.machine.id, machine: parsed.machine, device, mbox: claim.mbox, seq: 3, lastStateSeq: 0, label: hello.label, pv: 3, confirmed: true };
await L.enroll(h, cfm);

// ---- the phone's link ---------------------------------------------------------------------------------------------
const got = []; const refused = []; const statuses = [];
let link = createRelayLink({ api: phoneApi('1001'), rec, onEnv: (m) => got.push(m), onRefused: (r) => refused.push(r), onStatus: (s) => statuses.push(s), saveSeq: async () => {} });
link.start();
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(40); } return false; };
check('the phone gets the pairing result (ok, kind pair)', await until(() => got.some((m) => m.kind === 'result' && m.body.kind === 'pair' && m.body.ok)));
check('the phone gets the first state, verified and decrypted', await until(() => got.some((m) => m.kind === 'state' && m.body.pending?.length === 1)));
check('the relay reports the machine online', statuses.some((s) => s.relay === 'ok' && s.online === true));
const st = got.find((m) => m.kind === 'state').body;
const a = st.pending[0];

// ---- decisions ----------------------------------------------------------------------------------------------------
const pairing = { machine: rec.machine, device };
let seq = 2;
{
  const wrong = await P.makeDecision(pairing, { a, decision: 'approve', pin: '000000', useMin: st.console.use_min, seq: ++seq });
  await link.send(wrong.env);
  const r = await L.work();
  check('a wrong PIN is refused by the machine (code pin)', r[0]?.code === 'pin');
  check('…and the phone hears it', await until(() => got.some((m) => m.kind === 'result' && m.body.ref === wrong.n && m.body.code === 'pin')));
}
let approved;
{
  approved = await P.makeDecision(pairing, { a, decision: 'approve', pin: PIN, useMin: st.console.use_min, seq: ++seq });
  await link.send(approved.env);
  const r = await L.work();
  check('the right PIN approves (signature and PIN tag verified by the machine)', r[0]?.ok === true && r[0].approval.status === 'approved', JSON.stringify(r[0]));
  check('the phone gets the ok result with the approval status', await until(() => got.some((m) => m.kind === 'result' && m.body.ref === approved.n && m.body.ok && m.body.approval?.status === 'approved')));
  check('…and a fresh state without the request', await until(() => got.filter((m) => m.kind === 'state').at(-1)?.body.pending.length === 0));
}
{
  // a relay that replays the approval: the machine refuses it by its nonce
  await phoneApi('1001')(`/console/m/${rec.mbox}/send`, { method: 'POST', body: { env: approved.env } });
  const r = await L.work();
  check('a replayed decision is refused (replay)', r[0]?.code === 'replay');
}
{
  // a request that changed after the phone showed it
  L.approvals.set('B1B2C3D4E5F60718', { ...a, id: 'B1B2C3D4E5F60718', status: 'pending', params_hash: 'ef'.repeat(32) });
  const d = await P.makeDecision(pairing, { a: { ...a, id: 'B1B2C3D4E5F60718' }, decision: 'approve', pin: PIN, seq: ++seq });
  await link.send(d.env);
  const r = await L.work();
  check('a decision over other parameters is refused (changed)', r[0]?.code === 'changed');
  const deny = await P.makeDecision(pairing, { a: L.approvals.get('B1B2C3D4E5F60718'), decision: 'deny', seq: ++seq });
  await link.send(deny.env);
  const r2 = await L.work();
  check('a deny needs no PIN and is accepted', r2[0]?.ok === true && r2[0].approval.status === 'denied');
}
{
  const ping = await P.makePing(pairing, { seq: ++seq });
  await link.send(ping.env);
  const r = await L.work();
  check('ping answers pong', r[0]?.code === 'ok' && r[0].message === 'pong');
}

// ---- STOP past a full inbox ---------------------------------------------------------------------------------------
{
  let full = false;
  for (let i = 0; i < 120 && !full; i++) { try { await link.send((await P.makePing(pairing, { seq: ++seq })).env); } catch (e) { full = e.status === 429; } }
  check('the inbox fills up (429) when the machine does not read', full);
  const stop = await P.makeStop(pairing, { reason: 'from the e2e test', seq: ++seq });
  let sentOk = true; try { await link.send(stop.env); } catch { sentOk = false; }
  check('a STOP is still accepted by the relay', sentOk);
  const r = await L.work();
  check('the machine handles the STOP first and writes it', r[0]?.kind === 'stop' && r[0].ok === true && L.stop);
  check('the phone hears the STOP confirmed and the state shows it', await until(() => got.some((m) => m.kind === 'result' && m.body.ref === stop.n && m.body.ok) && got.filter((m) => m.kind === 'state').at(-1)?.body.stop));
}

// ---- a hostile relay ----------------------------------------------------------------------------------------------
{
  link.stop();
  const before = refused.length;
  // a state sealed by another key, put into the mailbox by someone holding the token (the relay itself could)
  const evil = await P.newKeys({ extractable: true });
  const forged = await P.seal(evil, device, 'state', { kind: 'state', pending: [{ id: 'FAKE' }] }, { seq: 999, exp: Date.now() + 86_400_000 });
  forged.from = L.me.id; // claims to be the machine
  await relayCall('PUT', `/m/${rec.mbox}/state`, { token: L.pairing.tok, body: { env: forged } });
  link = createRelayLink({ api: phoneApi('1001'), rec, onEnv: (m) => got.push(m), onRefused: (r) => refused.push(r), onStatus: () => {}, saveSeq: async () => {} });
  link.start();
  check('a state not signed by the paired machine is refused', await until(() => refused.length > before && refused.at(-1).code === 'signature'));
  check('…and never reaches the screen', !got.some((m) => m.body?.pending?.some?.((x) => x.id === 'FAKE')));
  link.stop();
  // an older, genuinely signed state (rollback)
  const old = await L.sealTo(L.dev, 'state', { kind: 'state', generated_at: Date.now() - 60_000, pending: [] }, 2);
  await relayCall('PUT', `/m/${rec.mbox}/state`, { token: L.pairing.tok, body: { env: old } });
  const b2 = refused.length;
  link = createRelayLink({ api: phoneApi('1001'), rec, onEnv: (m) => got.push(m), onRefused: (r) => refused.push(r), onStatus: () => {}, saveSeq: async () => {} });
  link.start();
  check('an older state (seq below the last accepted) is refused as rollback', await until(() => refused.length > b2 && refused.at(-1).code === 'rollback'), JSON.stringify(refused.at(-1)));
  link.stop();
  // another Telegram account cannot read or write the mailbox
  let other = null; try { await phoneApi('2002')(`/console/m/${rec.mbox}/state`); } catch (e) { other = e.status; }
  check('another Telegram account gets 404 for the mailbox', other === 404);
}

// ---- revoke: the machine drops the mailbox, the phone learns it -----------------------------------------------------
{
  let gone = false;
  link = createRelayLink({ api: phoneApi('1001'), rec, onEnv: () => {}, onRefused: () => {}, onStatus: () => {}, onGone: () => { gone = true; }, saveSeq: async () => {} });
  link.start();
  await relayCall('DELETE', `/m/${rec.mbox}`, { token: L.pairing.tok });
  check('after `console revoke` (DELETE) the phone link reports the pairing gone', await until(() => gone, 15000));
  link.stop();
}

relay.close();
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nconsole e2e: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
