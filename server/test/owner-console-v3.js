// Owner Console v3 (1.10): regression checks for the hands-on review of v2 (F1 .. F10). Each section is one of the
// reviewer's proofs of concept (p1 .. p5) turned into a check that fails on the reviewed head (50f71a8a) and passes with
// its fix. The phone-side ones (p4, p6, p7) live with the Mini App (site/app/screens/console/test, community/crew/test).
// Offline: a loopback relay on 127.0.0.1 that can answer every poll at once with what a hostile relay would hand over,
// and the WebCrypto-only simulated phone (test/owner-console-phone.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomBytes, pbkdf2Sync, createHmac } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-v3-'));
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
// a section that throws (an API of v3 missing on an older head) counts as one failed check, and the run goes on
async function section(name, fn) { try { await fn(); } catch (e) { check(`${name}: ran to the end`, false, String(e?.stack ?? e).split('\n').slice(0, 2).join(' ')); } }
// the event-loop share the link may take: 10% here; shared CI runners are noisier, so twice that there (v2 measured 31-99%)
const ELU_MAX = process.env.CI ? 0.2 : 0.1;

const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const approvals = await import('../src/approvals.js');
const wire = await import('../src/ownerconsole/wire.js');
const store = await import('../src/ownerconsole/store.js');
const core = await import('../src/ownerconsole/core.js');
const link = await import('../src/ownerconsole/link.js');
const { Phone, b64u: pb64u, pairAll } = await import('./owner-console-phone.js');

/* ---------- a relay (PROTOCOL 3) whose inbox can be replaced by a hostile hook ---------- */
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
function evilRelay() {
  const pairs = new Map(), boxes = new Map();
  let cur = 0;
  const r = { hooks: {}, stats: { inboxGets: 0, outboxPosts: 0, statePuts: 0 } };
  const box = (mbox) => { if (!boxes.has(mbox)) boxes.set(mbox, { inbox: [], outbox: [], state: null, tokenHash: null }); return boxes.get(mbox); };
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = null; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch { body = null; }
    const url = new URL(req.url, 'http://x');
    const send = (code, v) => { if (res.destroyed) return; res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const p = url.pathname;
    const auth = (mbox) => { const b = boxes.get(mbox); return b && b.tokenHash === sha(String(req.headers.authorization ?? '').replace(/^Bearer /, '')); };
    if (req.method === 'POST' && p === '/console/v1/pair/open') { pairs.set(body.pair, { mbox: body.mbox, claimed: false }); box(body.mbox).tokenHash = body.tokenHash; return send(200, { ok: true }); }
    const m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)\/(inbox|state|outbox)$/.exec(p);
    if (m) {
      if (!auth(m[1])) return send(403, { error: 'token' });
      const b = box(m[1]);
      if (m[2] === 'inbox' && req.method === 'GET') {
        r.stats.inboxGets++;
        if (r.hooks.inbox) { const out = await r.hooks.inbox(m[1], url, b); if (out) return send(200, out); }
        const after = Number(url.searchParams.get('after') ?? 0);
        const until = Date.now() + Math.min(Number(url.searchParams.get('wait') ?? 0), 1) * 1000;
        while (!b.inbox.some((x) => x.cursor > after) && Date.now() < until) await sleep(20);
        const items = b.inbox.filter((x) => x.cursor > after);
        return send(200, { items: items.map((x) => ({ cursor: String(x.cursor), env: x.env })), cursor: String(items.length ? items.at(-1).cursor : after) });
      }
      if (m[2] === 'state' && req.method === 'PUT') { r.stats.statePuts++; b.state = body.env; return send(200, { ok: true }); }
      if (m[2] === 'outbox' && req.method === 'POST') { r.stats.outboxPosts++; b.outbox.push({ cursor: ++cur, env: body.env }); return send(200, { ok: true }); }
    }
    const d = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)$/.exec(p);
    if (d && req.method === 'DELETE') { boxes.delete(d[1]); return send(200, { ok: true }); }
    send(404, { error: 'route' });
  });
  r.claim = async (pair, env) => { const pr = pairs.get(pair); if (!pr || pr.claimed) return { error: 'pair_claimed' }; pr.claimed = true; box(pr.mbox).inbox.push({ cursor: ++cur, env }); return { mbox: pr.mbox }; };
  r.inject = (mbox, env) => { box(mbox).inbox.push({ cursor: ++cur, env }); return cur; };
  r.outbox = async (mbox) => box(mbox).outbox.map((x) => x.env);
  r.inbox = (mbox) => box(mbox).inbox.map((x) => x.env);
  r.send = async (mbox, env) => ({ cursor: r.inject(mbox, env) });
  r.listen = () => new Promise((ok) => srv.listen(0, '127.0.0.1', () => { r.url = `http://127.0.0.1:${srv.address().port}`; ok(r); }));
  r.close = () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); });
  return r;
}
const relay = await evilRelay().listen();
process.env.LEEWAY_CONSOLE_RELAY = `${relay.url}/console/v1`;
const PASS = 'correct horse battery staple';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);
const FULL = { mode: 'full', maxUsd: 100 };
const pair = async (phone, opts = {}) => (await pairAll(link, phone, relay, signer, { approve: FULL, ...opts })).rec;
const mk = (usd = 12, to = '0x1111111111111111111111111111111111111111') => {
  const params = { chain: 'base', to, valueWei: String(Math.round(usd * 1000)) + String(Math.random()).slice(2, 8) };
  const a = approvals.createApproval({ kind: 'tx', params, summary: `send $${usd} to ${to.slice(0, 8)}`, valueUsd: usd, reasons: ['above the per-transaction limit'], counterparty: to });
  policy.recordEvent('approval_requested', { approval: a.id, usd, counterparty: to, expiresAt: a.expires_at, reasons: ['above the per-transaction limit'] });
  return { a, params };
};
const itemOf = (phone, id) => core.stateBody(phone.id).pending.find((x) => x.id === id);
const H = (phone, env, opts = {}) => core.handleEnvelope(env, { mbox: phone.mbox, ...opts });
const waitFor = async (fn, ms = 5000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await sleep(25); } };

/* ---------- p1 / F1: the pairing is two-way; the PIN key waits for code2 ---------- */
await section('F1', async () => {
  check('F1: the pairing exchange is v3 (pv 3); the string layout stays lc2_ (v2)', wire.PAIR_PV === 3 && wire.PAIR_V === 2);
  // a. honest pairing: the phone's reveal holds no PIN key; the terminal prints code2 only after code matched; the PIN key
  //    comes in pair-confirm, with the proof of code2
  const A = await Phone.create({ label: 'Phone A' });
  const o = await link.openPairing({ label: 'laptop' });
  await A.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS: 1 }); hp.catch(() => {});
  const { mbox, code } = await A.pairThrough(relay);
  const hello = await hp;
  const m = store.machine();
  const revealEnv = relay.inbox(mbox).find((e) => e.kind === 'pair-reveal' && e.from === A.id);
  const rvBody = wire.openBody(revealEnv, m.boxPriv);
  check('F1: the pair-reveal carries no PIN key (nothing to search offline before code2)', !('pinKey' in rvBody) && rvBody.pv === 3);
  check('F1: the terminal can name the machine key the phone shows (same format as the first line it prints)', hello.machineFingerprint === wire.fingerprint(m.signPub) && /^([0-9A-F]{2}:){7}[0-9A-F]{2}$/.test(hello.machineFingerprint));
  let early = '';
  try { await link.completePairing(hello, { signer, approve: FULL }); } catch (e) { early = e.message; }
  check('F1: completePairing refuses before the phone\'s code was checked', /not checked/.test(early) && store.listDevices().length === 0, early);
  const code2 = link.confirmCode(hello, code);
  check('F1: code2 is XXXXX-XXXXX, differs from code, and the phone computes the same one', /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code2) && code2 !== code && code2 === await A.code2());
  let noConfirm = '';
  try { await link.completePairing(hello, { signer, approve: FULL }); } catch (e) { noConfirm = e.message; }
  check('F1: completePairing refuses until the phone confirmed code2 (no device without the owner typing code2 into it)', /confirm/.test(noConfirm) && store.listDevices().length === 0, noConfirm);
  // a pair-confirm with a wrong confirmation (the phone did not have code2): refused, keeps waiting, nothing enrolled
  const wrong = await A.seal('pair-confirm', { pv: 3, pair: A.m.pair, commit: A.commitment, confirm: pb64u(randomBytes(32)), pinKey: pb64u(randomBytes(32)) });
  await relay.send(mbox, wrong);
  let wrongMsg = '';
  const tw = Date.now();
  try { await link.awaitConfirm(hello, { waitS: 1, now: () => (Date.now() - tw > 2500 ? Infinity : Date.now()) }); } catch (e) { wrongMsg = e.message; }
  check('F1: a pair-confirm without the proof of code2 is refused (nothing enrolled)', Boolean(wrongMsg) && store.listDevices().length === 0, wrongMsg.slice(0, 90));
  check('F1: a phone refuses to confirm with any code but the terminal\'s code2', await A.confirm('ZZZZZ-ZZZZZ').then(() => false, () => true));
  store.clearPending();

  // b. the full honest path: the record says pairing 3; the result's ref is the pair-confirm's nonce
  const B = await Phone.create({ label: 'Phone B', pin: '271828' });
  const r = await pairAll(link, B, relay, signer, { approve: FULL });
  check('F1: honest two-way pairing enrolls the device, its record says pairing 3', r.rec?.dev === B.id && store.listDevices().some((d) => d.dev === B.id && !d.problem && d.pairing === 3));
  const res = await waitFor(async () => { for (const e of await relay.outbox(r.mbox)) { try { const b = await B.open(e); if (b.kind === 'pair') return b; } catch { /* other */ } } return null; });
  check('F1: the pairing result answers the pair-confirm (its ref is the confirm envelope\'s nonce)', res?.ok === true && res.ref === r.hello.confirmN, `${res?.ref} vs ${r.hello.confirmN}`);

  // c. the PIN key Leeway stores cannot be searched offline: it is keyed by the phone's secret, and the PIN is stretched
  //    600 000 times. The reviewer's p4 search (PBKDF2 at 310 000 and at 600 000 over a slice holding the PIN) finds nothing
  const stored = store.storedDevices().find((x) => x.record?.dev === B.id);
  const pinKey = String(stored?.pinKey ?? '');
  const tries = ['271828', '271827', '000000'];
  const hit = tries.some((p) => [310_000, 600_000].some((it) => pbkdf2Sync(p, `leeway-console-pin\0${B.id}`, it, 32, 'sha256').toString('base64url') === pinKey));
  check('F1: the stored PIN key is not PBKDF2(PIN) alone: an offline search over PINs finds nothing without the phone\'s secret', pinKey.length > 20 && !hit);
  check('F1: PIN stretching raised to 600 000 PBKDF2-SHA-256 iterations (OWASP 2023)', wire.PIN_ITER === 600_000);
  const secret = randomBytes(32);
  const k1 = wire.pinKeyOf('271828', B.id, secret), k2 = wire.pinKeyOf('271828', B.id, randomBytes(32));
  const manual = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`leeway-console-pin-v3\0${B.id}\0`), pbkdf2Sync('271828', `leeway-console-pin\0${B.id}`, 600_000, 32, 'sha256')])).digest();
  check('F1: pinKey = HMAC(pinSecret, "leeway-console-pin-v3\\0" + id + "\\0" || PBKDF2(PIN, 600 000)); another secret, another key', k1.equals(manual) && !k1.equals(k2));
  // the phone's own PIN key matches what Leeway checks: an approve with its PIN is accepted
  B.mbox = r.mbox;
  const X = mk(5);
  const ap = H(B, await B.decision(itemOf(B, X.a.id), 'approve'));
  check('F1: an approve with the PIN chosen after code2 is accepted (phone and Leeway agree on the v3 PIN key)', ap.reply?.code === 'ok', ap.reply?.code);
  // d. a reveal that still carries pinKey (an old v2 phone) is refused: the v2 phone cannot pair a v3 Leeway
  const C = await Phone.create({ label: 'old phone' });
  const o2 = await link.openPairing({ label: null });
  await C.takePairing(o2.pairing);
  const hp2 = link.awaitHello({ waitS: 1 }); hp2.catch(() => {});
  const cl = await relay.claim(C.m.pair, await C.commit());
  const nonce = await waitFor(async () => (await relay.outbox(cl.mbox)).find((e) => e.kind === 'pair-nonce'));
  await C.takeNonce(nonce);
  await relay.send(cl.mbox, await C.seal('pair-reveal', { pv: 3, pair: C.m.pair, commit: C.commitment, nd: C.nd, pinKey: pb64u(randomBytes(32)) }));
  const raced = await Promise.race([hp2.then(() => 'resolved', () => 'rejected'), sleep(1500).then(() => 'waiting')]);
  check('F1: a pair-reveal that still carries a PIN key is not taken (the pairing does not move on with it)', raced !== 'resolved', raced);
  store.clearPending();
});

const D = await Phone.create({ label: 'Phone D', pin: '445566' });
await pair(D);

/* ---------- p2 section 5 / F10: approve while stopped ---------- */
await section('F10', async () => {
  policy.stopSpending({ by: 'cli', reason: 'test' });
  const X = mk(3);
  const it = itemOf(D, X.a.id);
  const r = H(D, await D.decision(it, 'approve'));
  const rec = approvals.getApprovalRecord(X.a.id);
  check('F10: an approve while spending is stopped gets "stopped", and nothing is recorded', r.reply?.code === 'stopped' && rec?.status === 'pending', `${r.reply?.code} / ${rec?.status}`);
  const dn = H(D, await D.decision(it, 'deny'));
  check('F10: a deny while stopped still works', dn.reply?.code === 'ok');
  policy.resumeSpending({ signer, by: 'cli' });
});

/* ---------- p4 section C / F5 (Leeway side): a STOP stamped with a poisoned clock offset ---------- */
await section('F5', async () => {
  const six = H(D, await D.stop('offset -6 h', { now: Date.now() - 6 * 3600e3 }));
  check('F5: a STOP whose iat is 6 h behind (a phone offset learned from a stale state) is honoured, not "expired"', six.reply?.code === 'ok', six.reply?.code);
  policy.resumeSpending({ signer, by: 'cli' });
  const ahead = H(D, await D.stop('offset +3 h', { now: Date.now() + 3 * 3600e3 }));
  check('F5: ...and one 3 h ahead too', ahead.reply?.code === 'ok', ahead.reply?.code);
  policy.resumeSpending({ signer, by: 'cli' });
  const week = H(D, await D.stop('9 days old', { now: Date.now() - 9 * 86400e3 }));
  check('F5: a STOP older than 7 days is still refused as expired (the bound on stored STOP nonces)', week.reply?.code === 'expired', week.reply?.code ?? week.drop);
  const X = mk(2);
  const dec = H(D, await D.decision(itemOf(D, X.a.id), 'deny', { now: Date.now() - 6 * 3600e3 }));
  check('F5: decisions keep the 5-minute window (only STOP is widened: it can only take permission away)', dec.reply?.code === 'expired', dec.reply?.code);
});

/* ---------- p5 step 5 / F8: a crash between decide() and the answer ---------- */
await section('F8', async () => {
  const X = mk(4);
  const env = await D.decision(itemOf(D, X.a.id), 'deny');
  const first = H(D, env);
  core.resetReplayWindow(); store.dropStoreCaches(); // a new process: the in-memory window is gone, the seen nonce stays on disk
  const again = H(D, env);
  check('F8: after a restart the copy is answered "replay" WITH the outcome read back from the ledger', first.reply?.code === 'ok' && again.reply?.code === 'replay' && again.reply.outcome?.ok === true && again.reply.outcome.approval?.status === 'denied', JSON.stringify(again.reply?.outcome ?? again.drop ?? null).slice(0, 100));
  const third = H(D, env);
  check('F8: the same copy once more: answered once more at most, then dropped', third.reply?.code === 'replay' || Boolean(third.drop));
  check('F8: ...and the copy after that is dropped without an answer', Boolean(H(D, env).drop));
  const S = await D.stop('crash test');
  H(D, S);
  core.resetReplayWindow(); store.dropStoreCaches();
  const s2 = H(D, S);
  check('F8: a STOP\'s copy after a restart carries the stop outcome while spending is stopped', s2.reply?.code === 'replay' && s2.reply.outcome?.ok === true && Number.isSafeInteger(s2.reply.outcome.stop?.seq), JSON.stringify(s2.reply?.outcome ?? null));
  policy.resumeSpending({ signer, by: 'cli' });
});

/* ---------- F2: cheap checks before disk work; seq.json writes coalesced ---------- */
await section('F2 unit', async () => {
  const X = mk(3);
  const it = itemOf(D, X.a.id);
  const devFile = path.join(process.env.LEEWAY_CONSOLE_DIR, 'devices.json'), seenFile = path.join(process.env.LEEWAY_CONSOLE_DIR, 'seen.json');
  const st0 = [fs.statSync(devFile).mtimeMs, fs.existsSync(seenFile) ? fs.statSync(seenFile).mtimeMs : 0];
  const junk = { ...(await D.decision(it, 'deny')), sig: pb64u(randomBytes(64)) };
  const t0 = performance.now();
  let drops = 0;
  for (let i = 0; i < 200; i++) if (H(D, junk).drop === 'bad device signature') drops++;
  const per = (performance.now() - t0) / 200;
  const st1 = [fs.statSync(devFile).mtimeMs, fs.existsSync(seenFile) ? fs.statSync(seenFile).mtimeMs : 0];
  check('F2: a bad-signature envelope from the enrolled id is dropped at the signature check, writing nothing', drops === 200 && st0[0] === st1[0] && st0[1] === st1[1], `${per.toFixed(2)} ms each`);
  const seqFile = path.join(process.env.LEEWAY_CONSOLE_DIR, 'seq.json');
  let writes = 0, last = fs.statSync(seqFile).mtimeMs + ':' + fs.statSync(seqFile).size;
  const seqs = [];
  for (let i = 0; i < 100; i++) { seqs.push(store.nextSeq(D.id)); const s = fs.statSync(seqFile); const k = `${s.mtimeMs}:${s.size}`; if (k !== last) { writes++; last = k; } }
  check('F2: 100 envelope seqs cost at most 2 seq.json writes (blocks of 64), strictly increasing', writes <= 2 && seqs.every((x, i) => i === 0 || x > seqs[i - 1]), `${writes} writes`);
  const onDisk = JSON.parse(fs.readFileSync(seqFile, 'utf8'))[D.id];
  check('F2: the reserved block on disk is ahead of every seq handed out (a restart never reuses one)', onDisk >= seqs.at(-1));
});

/* ---------- p3 / F2: a hostile relay floods the link; p3b: the worst batch ---------- */
async function measure(items, secs) {
  let c = 0;
  relay.hooks.inbox = items ? async () => ({ items: items.map((env) => ({ cursor: String(++c), env })), cursor: String(c) }) : null;
  const posts0 = relay.stats.outboxPosts;
  const elu0 = performance.eventLoopUtilization();
  const ac = new AbortController();
  const t0 = Date.now();
  const run = link.runLink({ waitS: 20, signal: ac.signal, refreshMs: 30_000 });
  await sleep(secs * 1000);
  ac.abort(); await run;
  const elu = performance.eventLoopUtilization(elu0).utilization;
  const dt = (Date.now() - t0) / 1000;
  relay.hooks.inbox = null;
  return { elu, replies: (relay.stats.outboxPosts - posts0) / dt };
}
await section('F2 flood', async () => {
  const A = await Phone.create({ label: 'Phone flood', pin: '246810' });
  await pair(A);
  for (let i = 0; i < 300; i++) mk(1 + (i % 5));
  const stops = [], decs = [], junk = [];
  for (let i = 0; i < 50; i++) stops.push(await A.stop('earlier', { now: Date.now() - 400_000 }));
  const R = mk(60); const it = itemOf(A, R.a.id); // above the 300 small ones: the state lists the 50 largest (N2)
  for (let i = 0; i < 50; i++) decs.push(await A.decision(it, 'deny', { now: Date.now() - 400_000 }));
  for (let i = 0; i < 50; i++) { const e = await A.decision(it, 'deny'); junk.push({ ...e, sig: pb64u(randomBytes(64)) }); }
  for (let i = 0; i < 50; i++) { const e = await A.stop('x'); junk.push({ ...e, sig: pb64u(randomBytes(64)) }); }
  await measure(null, 1); // warm: first state pushed
  const rep = await measure([...decs, ...stops], 8);
  const bad = await measure(junk, 5);
  check(`p3/F2: replay flood (50 old stops + 50 old denies per poll): event loop under ${ELU_MAX * 100}% busy`, rep.elu < ELU_MAX, `ELU ${(100 * rep.elu).toFixed(1)}%`);
  check('p3/F2: replay flood: under 20 sealed replies a second', rep.replies < 20, `${rep.replies.toFixed(1)}/s`);
  check(`p3/F2: junk flood (100 bad-signature envelopes per poll): event loop under ${ELU_MAX * 100}% busy`, bad.elu < ELU_MAX, `ELU ${(100 * bad.elu).toFixed(1)}%`);
  check('p3/F2: junk flood: no reply at all', bad.replies === 0, `${bad.replies.toFixed(1)}/s`);
  policy.resumeSpending({ signer, by: 'cli' });
  // p3b: one envelope of each junk kind against a ledger of ~3 000 entries
  for (let i = 0; i < 2700; i++) policy.recordEvent('approval_requested', { approval: `P3B${String(i).padStart(13, '0')}`, usd: 1, counterparty: '0x1111111111111111111111111111111111111111', expiresAt: new Date(Date.now() + 60_000).toISOString(), reasons: ['x'] });
  const jd = junk[0], js = junk[50];
  H(A, jd); H(A, js);
  let t0 = performance.now(); for (let i = 0; i < 50; i++) H(A, js); const perStop = (performance.now() - t0) / 50;
  t0 = performance.now(); for (let i = 0; i < 50; i++) H(A, jd); const perDec = (performance.now() - t0) / 50;
  const worst = 50 * perStop + 50 * perDec;
  check('p3b/F2: the worst junk batch a relay can hand over per poll (50 stop + 50 other) blocks the loop under 100 ms', worst < 100, `${worst.toFixed(1)} ms (v2: 310-430 ms)`);
});

/* ---------- hands-on review v3 N2 (p11): every pending request reaches the phone, not only those among the 20 newest ---------- */
await section('N2', async () => {
  const N = await Phone.create({ label: 'Phone N' });
  await pair(N);
  const big = mk(900);
  for (let i = 0; i < 20; i++) mk(1);
  const pendingInStore = () => JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')).items.filter((a) => a.status === 'pending' && a.kind !== 'roster' && Date.parse(a.expiresAt) > Date.now()).length;
  let st = core.stateBody(N.id);
  check('N2 (p11): a $900 request held before 20 newer $1 requests is still on the phone', st.pending.some((x) => x.id === big.a.id), `${st.pending.length} listed`);
  check('N2: the state counts every pending request (pending_total), and lists them all while they are at most 50', st.pending_total === pendingInStore() && st.pending.length === Math.min(core.PENDING_MAX, st.pending_total), `${st.pending_total} vs ${pendingInStore()}`);
  check('N2: `leeway-mcp approvals` lists it too, after the 20 newest (olderPendingApprovals)', approvals.olderPendingApprovals().some((x) => x.id === big.a.id) && !approvals.listApprovals().some((x) => x.id === big.a.id));
  const ordered = st.pending.every((x, i, xs) => i === 0 || approvals.consolePendingOrder(xs[i - 1], x) <= 0);
  check('N2: listed by value (largest first, unknown value first), then oldest first', ordered && st.pending.findIndex((x) => x.id === big.a.id) <= st.pending.findIndex((x) => x.value_usd != null && x.value_usd < 900));
  for (let i = 0; i < core.PENDING_MAX + 5; i++) mk(2);
  st = core.stateBody(N.id);
  check(`N2: past ${core.PENDING_MAX} pending requests the state lists ${core.PENDING_MAX}, the most important ones, and still counts all of them`, st.pending.length === core.PENDING_MAX && st.pending_total === pendingInStore() && st.pending_total > core.PENDING_MAX && st.pending.some((x) => x.id === big.a.id), `${st.pending.length} listed, ${st.pending_total} counted`);
  check('N2: the requests left out are the least important (none listed is below one left out)', (() => { const low = st.pending.at(-1); return st.pending.every((x) => approvals.consolePendingOrder(x, low) <= 0); })());
  const env = core.sealedState(N.id);
  check('N2: the sealed state with 50 pending requests stays under the state cap', env && Buffer.byteLength(JSON.stringify(env)) <= wire.STATE_MAX);
  // the order itself: unknown value first, then by value, then the older first
  const t = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const xs = [{ id: 'a', value_usd: 5, created_at: t(1) }, { id: 'b', value_usd: null, created_at: t(1) }, { id: 'c', value_usd: 900, created_at: t(1) }, { id: 'd', value_usd: 5, created_at: t(9) }].sort(approvals.consolePendingOrder);
  check('N2: consolePendingOrder = unknown value, then largest value, then oldest', xs.map((x) => x.id).join('') === 'bcda', xs.map((x) => x.id).join(''));
  // hands-on review 1.10 F10: the terminal header says that order (it said "largest value first", and an unpriced request
  // came first); the order itself is unchanged. An unpriced request is pushed to the older ones by 20 newer ones.
  const unpriced = approvals.createApproval({ kind: 'tx', params: { chain: 'base', to: '0x2222222222222222222222222222222222222222', valueWei: '1' }, summary: 'unpriced token', valueUsd: null, reasons: ['value unknown'], counterparty: '0x2222222222222222222222222222222222222222' });
  for (let i = 0; i < 20; i++) mk(1);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [(await import('node:url')).fileURLToPath(new URL('../src/index.js', import.meta.url)), 'approvals'], { encoding: 'utf8', env: process.env, timeout: 60_000 });
  const out = r.stdout ?? '';
  const header = out.split('\n').find((l) => / older requests? (is|are) still pending/.test(l)) ?? '';
  check('F10: `leeway-mcp approvals` heads the older pending requests with the order it uses', r.status === 0 && header.includes(`(${approvals.OLDER_PENDING_ORDER}):`) && !header.includes('(largest value first)'), header || (r.stderr ?? '').slice(0, 200));
  const after = out.slice(out.indexOf(header) + header.length);
  const listed = [...after.matchAll(/^([0-9A-Za-z]{6,})\s{2}pending/gm)].map((m) => m[1]);
  const expect = approvals.olderPendingApprovals().map((x) => x.id);
  check('F10: the older requests are listed in that order: the unpriced one first, then the $900, then the rest', listed.length === expect.length && listed.every((id, i) => id === expect[i]) && listed[0] === unpriced.id && listed[1] === big.a.id, `${listed.length} listed, first ${listed.slice(0, 2).join(' ')}`);
  check('F10: the order is consolePendingOrder, unchanged', expect.every((id, i, xs) => i === 0 || approvals.consolePendingOrder(approvals.olderPendingApprovals().find((x) => x.id === xs[i - 1]), approvals.olderPendingApprovals().find((x) => x.id === id)) <= 0));
});

/* ---------- p3c / F3: an honest relay, two phones, 3 000 stored requests ---------- */
await section('F3', async () => {
  // fill approvals.json directly (3 000 pending requests; createApproval one by one would rewrite the file 3 000 times)
  const db = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
  const tmpl = db.items.find((a) => a.status === 'pending');
  const base = db.items.length;
  for (let i = 0; db.items.length < base + 3000; i++) db.items.push({ ...tmpl, id: `F3${String(i).padStart(14, '0')}`, createdAt: new Date().toISOString() });
  fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(db));
  const P = await Phone.create({ label: 'Phone P' }), Q = await Phone.create({ label: 'Phone Q' });
  await pair(P, { approve: link.DEFAULT_RULE }); await pair(Q, { approve: link.DEFAULT_RULE });
  const m = await measure(null, 10);
  check(`p3c/F3: honest relay, 3+ phones, ${base + 3000} stored requests: the link stays under ${ELU_MAX * 100}% of the event loop`, m.elu < ELU_MAX, `ELU ${(100 * m.elu).toFixed(1)}%`);
  const t0 = performance.now(); const sh = core.stateShared(); core.stateBody(P.id, Date.now(), sh); core.stateBody(Q.id, Date.now(), sh);
  check('F3: one shared build serves every device (two device states)', performance.now() - t0 < 400, `${(performance.now() - t0).toFixed(0)} ms`);
});

/* ---------- F3: approvals.json is pruned; the ledger stays the record ---------- */
await section('F3 prune', async () => {
  const db = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
  const old = new Date(Date.now() - 9 * 86400e3).toISOString();
  const tmpl = db.items.find((a) => a.status === 'pending');
  db.items.push({ ...tmpl, id: 'OLDDENIED0000001', status: 'denied', decidedAt: old, createdAt: old, expiresAt: old });
  db.items.push({ ...tmpl, id: 'OLDEXPIRED000001', status: 'pending', createdAt: old, expiresAt: old });
  db.items.push({ ...tmpl, id: 'NEWDENIED0000001', status: 'denied', decidedAt: new Date().toISOString() });
  fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(db));
  const keepPending = db.items.filter((a) => a.status === 'pending' && Date.parse(a.expiresAt) > Date.now()).length;
  mk(1); // any write prunes
  const after = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')).items;
  const ids = new Set(after.map((a) => a.id));
  check('F3: finished requests older than 7 days are dropped from approvals.json (denied, expired)', !ids.has('OLDDENIED0000001') && !ids.has('OLDEXPIRED000001'));
  check('F3: recent finished requests and every pending one stay', ids.has('NEWDENIED0000001') && after.filter((a) => a.status === 'pending' && Date.parse(a.expiresAt) > Date.now()).length >= keepPending);
  check('F3: at most 2 000 finished requests are kept', approvals.KEEP_FINISHED === 2000 && approvals.PRUNE_AFTER_MS === 7 * 86400e3);
});

/* ---------- Agent Passport: the state carries the policy hash when that module exists ---------- */
await section('passport', async () => {
  const dev = D.id;
  core.setPassportLoader(async () => { throw Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }); });
  check('passport: no passport module -> refresh says null, the state has no passport field', (await core.refreshPassportState()) === null && !('passport' in core.stateBody(dev)));
  const hash = 'sha256:' + 'ab'.repeat(32);
  core.setPassportLoader(async () => ({ consolePassportState: async () => ({ policy_hash: hash, extra: 'x'.repeat(10) }) }));
  const ps = await core.refreshPassportState();
  const body = core.stateBody(dev);
  check('passport: a module with consolePassportState() -> state.passport = { policy_hash } (nothing else copied)', ps?.policy_hash === hash && body.passport?.policy_hash === hash && Object.keys(body.passport).length === 1);
  const env = core.sealedState(dev);
  check('passport: the sealed state stays under the state cap', env && Buffer.byteLength(JSON.stringify(env)) <= wire.STATE_MAX);
  const st1 = core.stateStamp();
  core.setPassportLoader(async () => ({ consolePassportState: async () => ({ policy_hash: 'sha256:' + 'cd'.repeat(32) }) }));
  await core.refreshPassportState();
  check('passport: a new policy hash changes the state stamp (the link pushes a new state)', core.stateStamp() !== st1);
  core.setPassportLoader(async () => ({ consolePassportState: async () => { throw new Error('broken'); } }));
  check('passport: a module that throws -> the field is left out, nothing else breaks', (await core.refreshPassportState()) === null && !('passport' in core.stateBody(dev)));
  core.setPassportLoader(async () => ({ consolePassportState: async () => ({ policy_hash: 'x'.repeat(500) }) }));
  check('passport: an oversized hash is not carried', (await core.refreshPassportState()) === null);
  core.setPassportLoader(async () => ({ other: 1 }));
  check('passport: a module without consolePassportState -> no field', (await core.refreshPassportState()) === null && !('passport' in core.stateBody(dev)));
  // the 1.10 package has passport.js: the real loader resolves its consolePassportState() and the state carries the hash of
  // the policy in force, the same one a passport issued now names (passport.currentPolicyHash)
  core.setPassportLoader(null);
  const pp = await import('../src/passport.js');
  check('passport: passport.js exports consolePassportState (the real loader resolves it)', typeof pp.consolePassportState === 'function');
  const real = await core.refreshPassportState({ maxAgeMs: 0 });
  const want = await pp.currentPolicyHash({ agent: null });
  const realBody = core.stateBody(dev);
  check('passport: with the real module the state carries passport.policy_hash = the policy hash in force', typeof want === 'string' && want.length > 0 && real?.policy_hash === want && realBody.passport?.policy_hash === want && Object.keys(realBody.passport).length === 1, JSON.stringify(realBody.passport ?? null));
  const realEnv = core.sealedState(dev);
  check('passport: the sealed state with the real passport hash stays under the state cap', realEnv && Buffer.byteLength(JSON.stringify(realEnv)) <= wire.STATE_MAX);
});

/* ---------- p2 section 8 / F6: STOP with the ledger broken BEFORE the enrollment line ---------- */
// last: the repaired ledger reads as one that went backwards to the high-water mark (no later section could pair)
await section('F6', async () => {
  mk(1); mk(1);
  const lf = process.env.LEEWAY_LEDGER.replace(/\.json$/, '.jsonl');
  const raw = fs.readFileSync(lf, 'utf8');
  const lines = raw.split('\n');
  const enrolledAt = lines.findIndex((l) => l.includes('console_enrolled') && l.includes(D.id));
  const i = Math.max(1, Math.floor(enrolledAt / 2));
  lines[i] = lines[i].replace(/"seq":(\d+)/, (x, n) => `"seq":${Number(n) + 1000}`);
  fs.writeFileSync(lf, lines.join('\n'));
  const broken = !policy.verifyLedger().ok;
  const s = H(D, await D.stop('ledger broken before the enrollment'));
  check('F6: with the ledger broken BEFORE the device\'s console_enrolled line, the phone\'s STOP is honoured', broken && i < enrolledAt && s.reply?.code === 'ok', s.reply?.code ?? s.drop);
  fs.writeFileSync(lf, raw);
  check('F6: the ledger verifies again after the repair', policy.verifyLedger().ok);
});

console.log(`\nowner console v3: ${passed} passed, ${failed} failed`);
await relay.close();
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows */ }
process.exit(failed ? 1 : 0);
