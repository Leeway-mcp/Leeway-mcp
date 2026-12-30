// Owner Console (preview, LEEWAY_CONSOLE=preview): ownerconsole/*.js against a loopback mock relay and a simulated phone
// written only with WebCrypto (test/owner-console-phone.js). Offline: the relay is a node http server on 127.0.0.1.
// Covers: flag-off inertness; pairing (code, MITM, enrollment signed and in the ledger); approve with PIN end to end
// through the link; forged, replayed, moved, altered, expired commands; revoked device; relay tampering, reordering and
// rollback; relay down (local approvals still work); STOP (no PIN, in deny-only, first in a batch); no resume command;
// wrong PIN lockout; deny-only and cap; approvals.json edited with a captured console proof; use-time re-verification.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'), LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none',
  LEEWAY_CONSOLE_DIR: path.join(dir, 'console'),
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const approvals = await import('../src/approvals.js');
const wire = await import('../src/ownerconsole/wire.js');
const store = await import('../src/ownerconsole/store.js');
const core = await import('../src/ownerconsole/core.js');
const link = await import('../src/ownerconsole/link.js');
const { verifyConsoleProof } = await import('../src/ownerconsole/proof.js');
const { Phone, b64u: pb64u, pairAll } = await import('./owner-console-phone.js');

/* ---------- mock relay (PROTOCOL section 3, device side without Telegram) ---------- */
function mockRelay() {
  const pairs = new Map(), boxes = new Map();
  let cur = 0;
  const r = { calls: 0, tamperIn: null, down: false, servedStates: [] };
  const box = (mbox) => { if (!boxes.has(mbox)) boxes.set(mbox, { inbox: [], outbox: [], state: null, tokenHash: null }); return boxes.get(mbox); };
  const srv = http.createServer(async (req, res) => {
    r.calls++;
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const u = new URL(req.url, 'http://x');
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const p = u.pathname;
    const auth = (mbox) => { const b = boxes.get(mbox); const t = String(req.headers.authorization ?? '').replace(/^Bearer /, ''); return b && b.tokenHash === (await_hash(t)); };
    if (req.method === 'POST' && p === '/console/v1/pair/open') { pairs.set(body.pair, { mbox: body.mbox, exp: body.exp, claimed: false }); box(body.mbox).tokenHash = body.tokenHash; return send(200, { ok: true }); }
    let m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)\/(inbox|state|outbox)$/.exec(p);
    if (m) {
      if (!auth(m[1])) return send(403, { error: 'token' });
      const b = box(m[1]);
      if (m[2] === 'inbox' && req.method === 'GET') {
        const after = Number(u.searchParams.get('after') ?? 0);
        const until = Date.now() + Math.min(Number(u.searchParams.get('wait') ?? 0), 1) * 1000;
        while (!b.inbox.some((x) => x.cursor > after) && Date.now() < until) await new Promise((ok) => setTimeout(ok, 30));
        const items = b.inbox.filter((x) => x.cursor > after);
        return send(200, { items: items.map((x) => ({ cursor: String(x.cursor), env: x.env })), cursor: String(items.length ? items.at(-1).cursor : after) });
      }
      if (m[2] === 'state' && req.method === 'PUT') { b.state = body.env; r.servedStates.push(body.env); return send(200, { ok: true }); }
      if (m[2] === 'outbox' && req.method === 'POST') { b.outbox.push({ cursor: ++cur, env: body.env }); return send(200, { ok: true }); }
    }
    m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)$/.exec(p);
    if (m && req.method === 'DELETE') { if (!auth(m[1])) return send(403, { error: 'token' }); boxes.delete(m[1]); return send(200, { ok: true }); }
    if (req.method === 'POST' && p === '/dev/pair/claim') { const pr = pairs.get(body.pair); if (!pr || pr.claimed) return send(409, { error: 'pair' }); pr.claimed = true; box(pr.mbox).inbox.push({ cursor: ++cur, env: body.env }); return send(200, { mbox: pr.mbox }); }
    m = /^\/dev\/m\/([A-Za-z0-9_-]+)\/(state|outbox|send)$/.exec(p);
    if (m) {
      const b = boxes.get(m[1]);
      if (!b) return send(404, { error: 'mbox' });
      if (m[2] === 'state') return send(200, { env: b.state });
      if (m[2] === 'outbox') return send(200, { items: b.outbox.map((x) => ({ cursor: String(x.cursor), env: x.env })) });
      if (m[2] === 'send') { const env = r.tamperIn ? r.tamperIn(body.env) : body.env; for (const e of Array.isArray(env) ? env : [env]) b.inbox.push({ cursor: ++cur, env: e }); return send(200, { cursor: String(cur) }); }
    }
    send(404, { error: 'route' });
  });
  const await_hash = (t) => crypto_hash(t);
  r.boxes = boxes;
  r.inject = (mbox, env) => box(mbox).inbox.push({ cursor: ++cur, env });
  r.listen = () => new Promise((ok) => srv.listen(0, '127.0.0.1', () => { r.url = `http://127.0.0.1:${srv.address().port}`; ok(r); }));
  r.close = () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); });
  return r;
}
const { createHash } = await import('node:crypto');
const crypto_hash = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const dev = (relay) => ({
  claim: async (pair, env) => (await fetch(`${relay.url}/dev/pair/claim`, { method: 'POST', body: JSON.stringify({ pair, env }), headers: { 'content-type': 'application/json', connection: 'close' } })).json(),
  send: async (mbox, env) => (await fetch(`${relay.url}/dev/m/${mbox}/send`, { method: 'POST', body: JSON.stringify({ env }), headers: { 'content-type': 'application/json', connection: 'close' } })).json(),
  state: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/state`, { headers: { connection: 'close' } })).json()).env,
  outbox: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/outbox`, { headers: { connection: 'close' } })).json()).items.map((x) => x.env),
});

/* ---------- 1. flag off: inert ---------- */
{
  let fetches = 0;
  const fakeFetch = async () => { fetches++; throw new Error('no network'); };
  check('flag off: startConsoleLink starts nothing', link.startConsoleLink() === null);
  const r = await link.runLink({ fetchImpl: fakeFetch });
  check('flag off: runLink returns at once without a request', r.started === false && fetches === 0);
  let threw = false;
  try { await link.openPairing({ fetchImpl: fakeFetch }); } catch (e) { threw = /preview/.test(e.message); }
  check('flag off: pairing refused', threw && fetches === 0);
  check('flag off: no console folder created', !fs.existsSync(process.env.LEEWAY_CONSOLE_DIR));
  check('flag off: a console proof never counts', verifyConsoleProof({ t: 'leeway-approval', v: 1, id: 'AAAAAAAAAAAAAAAA', paramsHash: 'x', decision: 'approve', useBy: new Date().toISOString() }, { via: 'console', v: 1 }) === false);
  process.env.LEEWAY_CONSOLE = 'yes';
  check('a wrong LEEWAY_CONSOLE value leaves it off and says so', !store.consolePreview() && /neither/.test(store.consoleSettingError() ?? ''));
}

/* ---------- 2. on, owner key, relay ---------- */
process.env.LEEWAY_CONSOLE = 'preview';
const relay = await mockRelay().listen();
process.env.LEEWAY_CONSOLE_RELAY = `${relay.url}/console/v1`;
{
  let threw = '';
  try { await link.openPairing(); } catch (e) { threw = e.message; }
  check('pairing without an owner key is refused', /owner key/.test(threw));
}
const PASS = 'correct horse battery';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);
check('owner key on', owner.ownerKeyConfigured());
check('relay must be https or loopback', store.relaySetting('http://example.com/x').error && !store.relaySetting('https://relay.example/console/v1').error);

// pairing helper (pairing v2): the phone takes the string, commits through the relay, takes the machine nonce, reveals;
// the terminal checks the code. `approve`: the rule signed into the enrollment (these tests approve, so full by default;
// the CLI's default is deny-only, tested in owner-console-v2.js)
async function pair(phone, { typed = null, approve = { mode: 'full', maxUsd: null } } = {}) {
  // exchange v3: the terminal checks the phone's code, the phone checks the terminal's code2 (pairAll)
  const { o, hello: h, rec } = await pairAll(link, phone, dev(relay), signer, { typed, approve });
  return { o, h, rec };
}

const phone = await Phone.create({ label: 'Arthur iPhone', pin: '246810' });
{
  // the relay (or Telegram) puts its own device in: it commits first. The machine nonce is bound to that commitment, so the
  // real phone refuses it and never shows a code; whatever the owner types is refused, nothing is enrolled
  const evil = await Phone.create({ label: 'evil' });
  const o = await link.openPairing({ label: null });
  await phone.takePairing(o.pairing); await evil.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS: 1 });
  hp.catch(() => {});
  await phone.commit(); // dropped by the relay
  const ev = await evil.pairThrough(dev(relay));
  const h = await hp;
  const nonceEnv = (await dev(relay).outbox(ev.mbox)).find((e) => e.kind === 'pair-nonce');
  let refused = false;
  try { await phone.takeNonce(nonceEnv); } catch { refused = true; }
  let noReveal = false;
  try { await phone.reveal(); } catch { noReveal = true; }
  check('pairing MITM: the machine nonce is for the commitment it took (the relay\'s): the real phone refuses it and reveals nothing', h.dev === evil.id && refused && noReveal);
  let threw = '';
  try { await link.completePairing(h, { code: 'AAAAA-AAAAA', signer }); } catch (e) { threw = e.message; }
  check('pairing MITM: the owner has no code from his phone; a guess is refused', /code does not match/.test(threw));
  check('pairing MITM: nothing enrolled', store.listDevices().length === 0);
  let threw2 = '';
  try { await pair(phone, { typed: 'AAAAA-AAAAA' }); } catch (e) { threw2 = e.message; }
  check('wrong code typed: refused, one try', /code does not match/.test(threw2) && store.readPending() === null);
}
const { rec } = await pair(phone);
check('pairing: device enrolled and active', store.listDevices().some((d) => d.dev === phone.id && !d.problem));
check('pairing: ledger records console_enrolled', policy.ledgerConsole().enrolled.get(phone.id)?.keyHash === wire.keyHashOf(phone.signPub));
check('pairing: device record signed by the owner key', owner.verifyProof(store.deviceRecordPayload(rec), store.storedDevices()[0].proof));
{
  const out = await dev(relay).outbox(phone.mbox);
  const r = await phone.open(out.at(-1));
  check('pairing: the phone gets a signed result it can open', r.kind === 'pair' && r.ok === true);
  const st = await phone.open(await dev(relay).state(phone.mbox));
  check('pairing: first state reaches the phone, encrypted and signed', st.kind === 'state' && st.console.device.id === phone.id && st.console.mode === 'full');
}

/* ---------- approvals to decide ---------- */
const mk = (usd = 12, to = '0x1111111111111111111111111111111111111111') => {
  const params = { chain: 'base', to, valueWei: String(usd * 1000) };
  const a = approvals.createApproval({ kind: 'tx', params, summary: `send $${usd} to ${to.slice(0, 8)}`, valueUsd: usd, reasons: ['above the per-transaction limit'], counterparty: to });
  policy.recordEvent('approval_requested', { approval: a.id, usd, counterparty: to, expiresAt: a.expires_at, reasons: ['above the per-transaction limit'] });
  return { a, params };
};
const pendingItem = (id) => core.stateBody(phone.id).pending.find((x) => x.id === id);
const H = (env) => core.handleEnvelope(env, { mbox: phone.mbox });

/* ---------- 3. end to end through the link: approve with the PIN ---------- */
const A1 = mk(12);
{
  const ac = new AbortController();
  const run = link.runLink({ waitS: 1, signal: ac.signal, refreshMs: 200 });
  // the phone waits for a state that lists A1
  let st = null;
  for (let i = 0; i < 60 && !st?.pending?.some((x) => x.id === A1.a.id); i++) { await new Promise((ok) => setTimeout(ok, 100)); try { st = await phone.open(await dev(relay).state(phone.mbox)); } catch { /* not yet */ } }
  const item = st?.pending?.find((x) => x.id === A1.a.id);
  check('e2e: the state lists the held request with summary, value, reasons, params hash and digest', item && item.summary.startsWith('send $12') && item.value_usd === 12 && item.reasons.length === 1 && /^[0-9a-f]{64}$/.test(item.params_hash) && item.can_approve === true);
  const env = await phone.decision(item, 'approve');
  await dev(relay).send(phone.mbox, env);
  let res = null;
  for (let i = 0; i < 60 && !res; i++) { await new Promise((ok) => setTimeout(ok, 100)); for (const e of await dev(relay).outbox(phone.mbox)) { try { const b = await phone.open(e); if (b.ref === env.n) res = b; } catch { /* other */ } } }
  check('e2e: approve result ok', res?.ok === true && res.code === 'ok', res?.message);
  check('e2e: the request is approved, by the console', approvals.getApproval(A1.a.id).status === 'approved' && /^console:/.test(approvals.getApproval(A1.a.id).decided_by));
  check('e2e: the ledger records the console device and nonce', policy.ledgerFirstDecision(A1.a.id)?.console?.dev === phone.id && policy.ledgerFirstDecision(A1.a.id)?.console?.n === env.n);
  // relay replays the same envelope
  relay.inject(phone.mbox, env);
  let replay = null;
  for (let i = 0; i < 40 && !replay; i++) { await new Promise((ok) => setTimeout(ok, 100)); for (const e of await dev(relay).outbox(phone.mbox)) { try { const b = await phone.open(e); if (b.ref === env.n && b.code === 'replay') replay = b; } catch { /* other */ } } }
  check('e2e: a replayed command is refused as a replay', replay?.ok === false);
  // the stop, end to end, ordered after a decision by the relay: handled first
  const A2 = mk(3);
  const it2 = pendingItem(A2.a.id);
  const dEnv = await phone.decision(it2, 'deny');
  const sEnv = await phone.stop('saw something odd');
  relay.inject(phone.mbox, dEnv); relay.inject(phone.mbox, sEnv);
  let stopRes = null;
  for (let i = 0; i < 60 && !stopRes; i++) { await new Promise((ok) => setTimeout(ok, 100)); for (const e of await dev(relay).outbox(phone.mbox)) { try { const b = await phone.open(e); if (b.ref === sEnv.n) stopRes = b; } catch { /* other */ } } }
  check('e2e: STOP from the phone stops spending', stopRes?.ok === true && Boolean(policy.spendStop()) && /^console:/.test(policy.spendStop().by), stopRes?.message);
  check('e2e: the deny went through too', approvals.getApproval(A2.a.id).status === 'denied');
  check('e2e: the relay put the deny first, the stop was handled first', policy.ledgerFirstDecision(A2.a.id)?.seq > stopRes?.stop?.seq);
  const states = [];
  for (const e of relay.servedStates) { try { states.push(await new Phone().open.call(Object.assign(Object.create(Phone.prototype), phone, { lastStateSeq: 0 }), e)); } catch { /* other */ } }
  check('e2e: the state shows the stop', states.some((s) => s.stop && /^console:/.test(s.stop.by)));
  ac.abort();
  await run;
  // the using side: consume works for exactly these parameters, once
  check('use: a console approval is usable for its exact parameters', approvals.checkApproval(A1.a.id, A1.params) === null);
  check('use: not for other parameters (altered amount)', /different parameters/.test(approvals.checkApproval(A1.a.id, { ...A1.params, valueWei: '999999' }) ?? ''));
  check('use: not for another URL/recipient', /different parameters/.test(approvals.checkApproval(A1.a.id, { ...A1.params, to: '0x2222222222222222222222222222222222222222' }) ?? ''));
}
// resume is the terminal's: resume for the next tests
{
  const r = policy.resumeSpending({ signer, by: 'cli' });
  check('only the terminal resumes (owner key)', r.resumed === true || !policy.spendStop(), JSON.stringify(r).slice(0, 120));
}

/* ---------- 4. refusals, envelope by envelope ---------- */
{
  const B = mk(7);
  const item = pendingItem(B.a.id);
  // forged: signed with another key, claiming the phone's id
  const forger = await Phone.create();
  await forger.takePairing(wire.pairingString({ pair: phone.m.pair, signPub: phone.m.signPub, boxPub: phone.m.boxPub }));
  const forged = await phone.decision(item, 'approve', { signKey: forger.sign.privateKey });
  check('forged envelope signature: dropped, nothing decided', /signature/.test(H(forged).drop ?? '') && approvals.getApproval(B.a.id).status === 'pending');
  // forged inner signature with a valid envelope signature: the relay cannot do this, but check the inner check anyway
  const inner = await (async () => { const n = pb64u(crypto.getRandomValues(new Uint8Array(16))), now = Date.now(); const d = { t: 'leeway-console-decision', v: 1, machine: phone.m.machine, dev: phone.id, approval: item.id, decision: 'approve', paramsHash: item.params_hash, c: item.c, useBy: new Date(now + 15 * 60_000).toISOString(), n, iat: now, exp: now + 300_000 }; return phone.seal('decision', { d, s: await phone.signDomain('decision', d, forger.sign.privateKey), pin: await phone.pinTag(d) }, { n, now }); })();
  check('forged decision signature inside a good envelope: refused', H(inner).reply?.code === 'bad-signature' && approvals.getApproval(B.a.id).status === 'pending');
  // a decision for another approval: the phone signed it for B, the relay cannot re-target it; a decision naming B with C's hash is refused
  const C = mk(9);
  const itemC = pendingItem(C.a.id);
  const cross = await phone.decision({ ...item, params_hash: itemC.params_hash }, 'approve');
  check('decision with another request\'s parameters hash: refused as changed', H(cross).reply?.code === 'changed' && approvals.getApproval(B.a.id).status === 'pending');
  // relay moves the ciphertext of one envelope into another header
  const e1 = await phone.decision(item, 'approve'), e2 = await phone.decision(itemC, 'deny');
  check('relay swaps ciphertexts between envelopes: dropped', /signature/.test(H({ ...e2, ct: e1.ct }).drop ?? ''));
  // relay flips a byte
  const flip = { ...e1, ct: e1.ct.slice(0, 10) + (e1.ct[10] === 'A' ? 'B' : 'A') + e1.ct.slice(11) };
  check('relay alters a byte: dropped', /signature/.test(H(flip).drop ?? ''));
  // relay changes the kind (decision -> stop)
  check('relay changes the kind: dropped', /signature/.test(H({ ...e1, kind: 'stop' }).drop ?? ''));
  // unknown kind (no resume command exists)
  check('a "resume" command does not exist: dropped as malformed', /unknown kind/.test(H({ ...e1, kind: 'resume' }).drop ?? ''));
  // expired
  const old = await phone.decision(item, 'approve', { now: Date.now() - 10 * 60_000 });
  check('expired command: refused, nothing decided', H(old).reply?.code === 'expired' && approvals.getApproval(B.a.id).status === 'pending');
  const future = await phone.decision(item, 'approve', { now: Date.now() + 10 * 60_000 });
  check('command from the future: refused', H(future).reply?.code === 'expired');
  const long = await phone.decision(item, 'approve', { ttlMs: 60 * 60_000 });
  check('command with a lifetime above 5 minutes: refused', H(long).reply?.code === 'expired');
  // a use-by far in the future
  const lateUse = await phone.decision(item, 'approve', { useMin: 120 });
  check('approve with a use-by beyond the window: refused by decide()', H(lateUse).reply?.code === 'refused' && approvals.getApproval(B.a.id).status === 'pending');
  // wrong mailbox
  check('a command arriving in another mailbox: dropped', /mailbox/.test(core.handleEnvelope(await phone.decision(item, 'deny'), { mbox: 'AAAAAAAAAAAAAAAAAAAAAA' }).drop ?? ''));
  // other machine
  const otherMachine = await phone.decision(item, 'deny', { to: 'BBBBBBBBBBBBBBBBBBBBBB' });
  check('a command for another machine: dropped', /another machine/.test(H(otherMachine).drop ?? ''));
  // the request changed after the phone showed it (its summary edited in approvals.json)
  const db = JSON.parse(fs.readFileSync(approvals.approvalsFile, 'utf8'));
  db.items.find((x) => x.id === B.a.id).summary = 'send $7 to a friend';
  fs.writeFileSync(approvals.approvalsFile, JSON.stringify(db));
  check('request edited after display (content digest): refused as changed', H(await phone.decision(item, 'approve')).reply?.code === 'changed' && approvals.getApproval(B.a.id).status === 'pending');
  const fresh = pendingItem(B.a.id);
  // wrong PIN, then right PIN
  const w = H(await phone.decision(fresh, 'approve', { pin: '000000' }));
  check('wrong PIN: refused with tries left', w.reply?.code === 'pin' && w.reply.pin_tries_left === 4 && approvals.getApproval(B.a.id).status === 'pending');
  const noPin = H(await phone.decision(fresh, 'approve', { pin: null }));
  check('approve without a PIN: refused', noPin.reply?.code === 'pin');
  // the agent captures the wrong-PIN approval signature and writes it into approvals.json as approved
  const cap = await phone.decision(fresh, 'approve', { pin: '999999' });
  H(cap); // refused (wrong PIN)
  const body = (() => { const m = store.machine(); return wire.openBody(cap, m.boxPriv); })();
  const db2 = JSON.parse(fs.readFileSync(approvals.approvalsFile, 'utf8'));
  Object.assign(db2.items.find((x) => x.id === B.a.id), { status: 'approved', useBy: body.d.useBy, decidedBy: 'console:x', decidedAt: new Date().toISOString(), proof: { via: 'console', v: 1, dev: phone.id, sig: body.s, c: body.d.c, n: body.d.n, iat: body.d.iat, exp: body.d.exp, pin: body.pin } });
  fs.writeFileSync(approvals.approvalsFile, JSON.stringify(db2));
  check('approvals.json edited with a captured, refused console signature: not usable', /no valid owner signature/.test(approvals.checkApproval(B.a.id, B.params) ?? '') && approvals.consume(B.a.id, B.params) !== null);
  // and with a right-PIN signature that Leeway never accepted (never sent): the ledger has no decision for it
  const fresh2 = { ...fresh };
  const never = await phone.decision(fresh2, 'approve');
  const nb = wire.openBody(never, store.machine().boxPriv);
  db2.items.find((x) => x.id === B.a.id).proof = { via: 'console', v: 1, dev: phone.id, sig: nb.s, c: nb.d.c, n: nb.d.n, iat: nb.d.iat, exp: nb.d.exp, pin: nb.pin };
  db2.items.find((x) => x.id === B.a.id).useBy = nb.d.useBy;
  fs.writeFileSync(approvals.approvalsFile, JSON.stringify(db2));
  check('approvals.json edited with a valid console signature the ledger never recorded: not usable', /no valid owner signature/.test(approvals.checkApproval(B.a.id, B.params) ?? ''));
  check('a console proof never verifies as an owner signature (grants, sessions, resume)', owner.verifyProof({ t: 'leeway-approval', v: 1, id: B.a.id, paramsHash: 'x', decision: 'approve', useBy: nb.d.useBy }, { via: 'console', sig: nb.s }) === false);
  // the deny of C still works; it needs no PIN
  check('deny without a PIN works', H(await phone.decision(itemC, 'deny', { pin: null })).reply?.code === 'ok' && approvals.getApproval(C.a.id).status === 'denied');
  check('a decision on a decided request: not pending', H(await phone.decision(itemC, 'approve')).reply?.code === 'not-pending');
}

/* ---------- 5. modes and cap ---------- */
{
  const D = mk(40);
  process.env.LEEWAY_CONSOLE_APPROVE = 'deny-only';
  const it = pendingItem(D.a.id);
  check('deny-only: the state says it cannot be approved', it.can_approve === false && /deny-only/.test(it.why_not));
  check('deny-only: approve refused', H(await phone.decision(it, 'approve')).reply?.code === 'mode' && approvals.getApproval(D.a.id).status === 'pending');
  const s = H(await phone.stop());
  check('deny-only: STOP still works (no PIN)', s.reply?.code === 'ok' && Boolean(policy.spendStop()));
  policy.resumeSpending({ signer, by: 'cli' });
  process.env.LEEWAY_CONSOLE_APPROVE = 'sometimes';
  check('an unreadable approve mode fails closed to deny-only', store.approveSetting().mode === 'deny-only');
  delete process.env.LEEWAY_CONSOLE_APPROVE;
  process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD = '25';
  check('cap: $40 above a $25 cap refused', H(await phone.decision(pendingItem(D.a.id), 'approve')).reply?.code === 'cap');
  const E = mk(20);
  const ok = H(await phone.decision(pendingItem(E.a.id), 'approve'));
  check('cap: $20 under a $25 cap approved', ok.reply?.code === 'ok' && approvals.checkApproval(E.a.id, E.params) === null, ok.reply?.message);
  process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD = '10';
  check('cap lowered later: the unused $20 console approval is no longer usable', approvals.checkApproval(E.a.id, E.params) !== null);
  delete process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD;
  check('cap removed: usable again (nothing was consumed)', approvals.checkApproval(E.a.id, E.params) === null);
  check('flag turned off: the console approval is not usable', (() => { process.env.LEEWAY_CONSOLE = 'off'; const r = approvals.checkApproval(E.a.id, E.params); process.env.LEEWAY_CONSOLE = 'preview'; return r !== null; })());
  check('consume uses it once', approvals.consume(E.a.id, E.params) === null && approvals.consume(E.a.id, E.params) !== null);
  // probation (1.9.0): the device was enrolled by the owner key; with that key on probation a console approval counts only
  // within the per-transaction limit (and the daily limit), like a passkey it enrolled
  const probation = await import('../src/probation.js');
  const P1 = mk(40), P2 = mk(20);
  check('probation set-up: both approved from the console', H(await phone.decision(pendingItem(P1.a.id), 'approve')).reply?.code === 'ok' && H(await phone.decision(pendingItem(P2.a.id), 'approve')).reply?.code === 'ok');
  probation.setOwnerTrust({ label: 'unconfirmed', probation: true }, { perTxUsd: () => 25, dailyProblem: () => null, telegramCounts: false });
  check('probation: a $40 console approval is above the $25 per-transaction limit: not usable', /per-transaction limit/.test(approvals.checkApproval(P1.a.id, P1.params) ?? ''));
  check('probation: a $20 console approval is usable', approvals.checkApproval(P2.a.id, P2.params) === null);
  probation.setOwnerTrust({ label: 'unconfirmed', probation: true }, { perTxUsd: () => 25, dailyProblem: () => 'over the daily limit', telegramCounts: false });
  check('probation: not usable when the daily limit has no room', /daily limit/.test(approvals.checkApproval(P2.a.id, P2.params) ?? ''));
  const ps = H(await phone.stop('probation stop'));
  check('probation: STOP from the phone still works', ps.reply?.code === 'ok' && Boolean(policy.spendStop()));
  probation.setOwnerTrust(null);
  policy.resumeSpending({ signer, by: 'cli' });
  globalThis.__F = mk(5);
}

/* ---------- 6. state integrity on the phone ---------- */
{
  const s1 = core.sealedState(phone.id), s2 = core.sealedState(phone.id);
  const p2 = Object.assign(Object.create(Phone.prototype), phone, { lastStateSeq: 0 });
  await p2.open(s2);
  let rb = '';
  try { await p2.open(s1); } catch (e) { rb = e.message; }
  check('phone refuses an older state (relay rollback)', /rollback/.test(rb));
  const m = store.machine();
  const fake = wire.seal({ kind: 'state', from: m.id, to: phone.id, seq: 10_000, body: { kind: 'state', pending: [] }, signPriv: wire.newKeyPair().privateKey, toBoxPub: phone.boxPub, ttlMs: 60_000 });
  let bad = '';
  try { await p2.open(fake); } catch (e) { bad = e.message; }
  check('phone refuses a state not signed by the paired machine key', /signature/.test(bad));
}

/* ---------- 7. PIN lockout and revocation ---------- */
{
  const F = globalThis.__F;
  // approve G now (unused), then revoke: it must be void
  const G = mk(6);
  check('approve before revoke', H(await phone.decision(pendingItem(G.a.id), 'approve')).reply?.code === 'ok');
  check('usable before revoke', approvals.checkApproval(G.a.id, G.params) === null);
  let last = null;
  for (let i = 0; i < 5; i++) last = H(await phone.decision(pendingItem(F.a.id), 'approve', { pin: '111111' }));
  check('five wrong PINs revoke the device', last.reply?.code === 'pin' && last.reply.pin_tries_left === 0 && policy.ledgerConsole().revoked.has(phone.id));
  check('the lockout answer still reaches the phone', core.sealedReply(phone.id, last.reply) !== null);
  check('revoked: the device cannot act (dropped)', /revoked|unknown/.test(H(await phone.stop()).drop ?? ''));
  check('revoked: its unused approval is void', approvals.checkApproval(G.a.id, G.params) !== null);
  // restoring devices.json does not bring it back
  const devFile = path.join(process.env.LEEWAY_CONSOLE_DIR, 'devices.json');
  fs.writeFileSync(devFile, JSON.stringify({ v: 1, devices: [{ record: rec, proof: { via: 'owner', sig: owner.signAsOwner(signer, store.deviceRecordPayload(rec)) }, tok: 'x', pinKey: pb64u(await phone.pinKey()), pinFails: 0 }] }));
  check('restored devices.json: still revoked (the ledger says so)', store.listDevices()[0].problem === 'revoked' && approvals.checkApproval(G.a.id, G.params) !== null);
  // an enrollment the owner did not sign (an agent writes a device record with its own key)
  const agentPhone = await Phone.create({ label: 'agent' });
  policy.recordConsoleEvent('console_enrolled', { dev: agentPhone.id, keyHash: wire.keyHashOf(agentPhone.signPub), label: 'agent' });
  const agentPin = pb64u(await agentPhone.pinKey());
  store.updateDevices((d) => { d.devices.push({ record: { dev: agentPhone.id, machine: store.machine().id, signPub: agentPhone.signPub, boxPub: agentPhone.boxPub, label: 'agent', mbox: 'CCCCCCCCCCCCCCCCCCCCCC', createdAt: new Date().toISOString() }, proof: { via: 'owner', sig: 'AAAA' }, tok: 'x', pinKey: agentPin }); });
  check('a device record without the owner\'s signature cannot act', /not signed with the owner key/.test(store.listDevices().find((d) => d.dev === agentPhone.id)?.problem ?? ''));
}

/* ---------- 8. relay down: local approvals unaffected ---------- */
{
  const phone2 = await Phone.create({ label: 'second' });
  await pair(phone2);
  await relay.close();
  const ac = new AbortController();
  const lines = [];
  const run = link.runLink({ waitS: 1, signal: ac.signal, log: (l) => lines.push(l) });
  const K = mk(4);
  const out = approvals.decide(K.a.id, 'approve', 'cli', { signer });
  check('relay down: the terminal approves as always', out.status === 'approved' && approvals.checkApproval(K.a.id, K.params) === null);
  await new Promise((ok) => setTimeout(ok, 1500));
  ac.abort();
  const r = await run;
  check('relay down: the link keeps running, says so once, never throws', r.started === true && lines.some((l) => /not reachable/.test(l)) && lines.length < 5, lines.join(' | ').slice(0, 160));
  check('relay down: a stop still works from the terminal', Boolean(policy.stopSpending({ by: 'cli' }).seq) && Boolean(policy.spendStop()));
}

/* ---------- 9. the CLI ---------- */
{
  const { spawnSync } = await import('node:child_process');
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'index.js');
  const run = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...extra }, encoding: 'utf8', timeout: 60_000 });
  const off = run(['console', 'list'], { LEEWAY_CONSOLE: '' });
  check('CLI: console with the flag off refuses and names the flag', off.status === 1 && /LEEWAY_CONSOLE=preview/.test(off.stderr), off.stderr.slice(0, 160));
  const list = run(['console', 'list']);
  check('CLI: console list shows the revoked device', list.status === 0 && list.stdout.includes(phone.id) && /revoked/.test(list.stdout), (list.stderr || list.stdout).slice(0, 200));
  const pairNoTty = run(['console', 'pair']);
  check('CLI: console pair needs a terminal', pairNoTty.status === 1 && /terminal/.test(pairNoTty.stderr));
  const help = run(['help'], { LEEWAY_CONSOLE: '' });
  check('CLI: with the flag off, help names console only as one preview line', help.status === 0 && (help.stdout.match(/console pair/g) ?? []).length === 1 && /console pair \| list \| revoke \| status \| run +\(preview, LEEWAY_CONSOLE=preview/.test(help.stdout) && !/usage: leeway-mcp console/.test(help.stdout), `status ${help.status} ${help.error?.code ?? ''} ${String(help.stderr ?? '').slice(0, 160)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
await globalThis[Symbol.for('undici.globalDispatcher.1')]?.destroy?.().catch(() => {});
process.exitCode = failed ? 1 : 0;
