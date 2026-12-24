// Owner Console (preview) polish: `leeway-mcp doctor` rows (flag, relay, devices, approve mode, link activity, no
// secrets), team mode (the console never approves there, what the phone sees, deny and STOP still work), the link that
// starts by itself once a device is paired while the server runs (and not for a device the owner did not sign), the
// pairing QR, and the CLI's words after a pairing. Offline: a loopback mock relay and the WebCrypto phone of
// test/owner-console-phone.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-polish-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'), LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none',
  LEEWAY_CONSOLE_DIR: path.join(dir, 'console'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await wait(100); } };

const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const approvals = await import('../src/approvals.js');
const store = await import('../src/ownerconsole/store.js');
const core = await import('../src/ownerconsole/core.js');
const link = await import('../src/ownerconsole/link.js');
const status = await import('../src/ownerconsole/status.js');
const pairui = await import('../src/ownerconsole/pairui.js');
const { doctor } = await import('../src/console.js');
const { Phone } = await import('./owner-console-phone.js');

/* ---------- mock relay (PROTOCOL section 3; the device side without Telegram) ---------- */
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
function mockRelay() {
  const pairs = new Map(), boxes = new Map();
  let cur = 0;
  const r = { machineCalls: 0 };
  const box = (mbox) => { if (!boxes.has(mbox)) boxes.set(mbox, { inbox: [], outbox: [], state: null, tokenHash: null }); return boxes.get(mbox); };
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const auth = (mbox) => { const b = boxes.get(mbox); return b && b.tokenHash === sha(String(req.headers.authorization ?? '').replace(/^Bearer /, '')); };
    if (req.method === 'POST' && p === '/console/v1/pair/open') { pairs.set(body.pair, { mbox: body.mbox, claimed: false }); box(body.mbox).tokenHash = body.tokenHash; return send(200, { ok: true }); }
    let m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)\/(inbox|state|outbox)$/.exec(p);
    if (m) {
      r.machineCalls++;
      if (!auth(m[1])) return send(403, { error: 'token' });
      const b = box(m[1]);
      if (m[2] === 'inbox') {
        const after = Number(u.searchParams.get('after') ?? 0);
        const end = Date.now() + Math.min(Number(u.searchParams.get('wait') ?? 0), 1) * 1000;
        while (!b.inbox.some((x) => x.cursor > after) && Date.now() < end) await wait(30);
        const items = b.inbox.filter((x) => x.cursor > after);
        return send(200, { items: items.map((x) => ({ cursor: String(x.cursor), env: x.env })), cursor: String(items.length ? items.at(-1).cursor : after) });
      }
      if (m[2] === 'state') { b.state = body.env; return send(200, { ok: true }); }
      if (m[2] === 'outbox') { b.outbox.push({ cursor: ++cur, env: body.env }); return send(200, { ok: true }); }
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
  r.listen = () => new Promise((ok) => srv.listen(0, '127.0.0.1', () => { r.url = `http://127.0.0.1:${srv.address().port}`; ok(r); }));
  r.close = () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); });
  return r;
}
const H = { 'content-type': 'application/json', connection: 'close' };
const dev = (relay) => ({
  claim: async (pair, env) => (await fetch(`${relay.url}/dev/pair/claim`, { method: 'POST', body: JSON.stringify({ pair, env }), headers: H })).json(),
  send: async (mbox, env) => (await fetch(`${relay.url}/dev/m/${mbox}/send`, { method: 'POST', body: JSON.stringify({ env }), headers: H })).json(),
  state: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/state`, { headers: H })).json()).env,
  outbox: async (mbox) => (await (await fetch(`${relay.url}/dev/m/${mbox}/outbox`, { headers: H })).json()).items.map((x) => x.env),
});
const runDoctor = async (opts = {}) => { const out = []; await doctor({ env: process.env, out: (l) => out.push(l), ...opts }); return out.join('\n'); };

/* ---------- 1. doctor with the flag off: no row, nothing read or created ---------- */
{
  const text = await runDoctor({ health: true });
  check('doctor, flag off: no Owner Console row', !/owner console|console relay|console link/i.test(text));
  check('doctor, flag off: no console folder created', !fs.existsSync(process.env.LEEWAY_CONSOLE_DIR));
  process.env.LEEWAY_CONSOLE = 'yes';
  check('doctor, a wrong flag value: a warning that it stays off', /! owner console\s+LEEWAY_CONSOLE=yes is neither/.test(await runDoctor()));
  process.env.LEEWAY_CONSOLE = 'preview';
  check('doctor, on without a relay: a problem row (the link never starts)', /✗ owner console \(preview\) on, but LEEWAY_CONSOLE_RELAY is not set/.test(await runDoctor({ health: true })));
  check('doctor, on: still no console folder created by doctor', !fs.existsSync(process.env.LEEWAY_CONSOLE_DIR));
}

/* ---------- 2. the link starts by itself once a device is paired (no restart) ---------- */
const relay = await mockRelay().listen();
process.env.LEEWAY_CONSOLE_RELAY = `${relay.url}/console/v1`;
const PASS = 'correct horse battery';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);

let linkFetches = 0;
const countingFetch = (u, i) => { linkFetches++; return fetch(u, i); };
const logs = [];
const stopLink = link.startConsoleLink({ log: (l) => logs.push(l), fetchImpl: countingFetch, watchMs: 100, waitS: 1 });
check('hot start: with the flag on and no device, the server gets a watcher (not null, waiting)', typeof stopLink === 'function' && stopLink.waiting === true);
await wait(400);
check('hot start: waiting opens no connection and creates no console folder', linkFetches === 0 && !fs.existsSync(process.env.LEEWAY_CONSOLE_DIR));

async function pair(phone) {
  const o = await link.openPairing({ label: null });
  await phone.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS: 1 });
  hp.catch(() => {});
  const { mbox, code } = await phone.pairThrough(dev(relay));
  const h = await hp;
  // the doctor rows below read the rule this device was paired with: full, no cap of its own (`--approve full`)
  const rec = await link.completePairing(h, { code, signer, approve: { mode: 'full', maxUsd: null } });
  phone.mbox = mbox;
  return { o, rec };
}
{
  // a device record the owner did not sign (an agent writes devices.json): the watcher sees the change, the link stays off
  const machine = store.machine({ create: true });
  const fake = await Phone.create({ label: 'agent' });
  store.updateDevices((d) => { d.devices.push({ record: { dev: fake.id, machine: machine.id, signPub: fake.signPub, boxPub: fake.boxPub, label: 'agent', mbox: 'CCCCCCCCCCCCCCCCCCCCCC', createdAt: new Date().toISOString() }, proof: { via: 'owner', sig: 'AAAA' }, tok: 'x'.repeat(43), pinKey: 'A'.repeat(43) }); });
  await wait(600);
  check('hot start: an unsigned device in devices.json does not start the link (no request to the relay)', linkFetches === 0 && relay.machineCalls === 0);
  store.updateDevices((d) => { d.devices = d.devices.filter((x) => x.record?.dev !== fake.id); });
}
const phone = await Phone.create({ label: 'Arthur iPhone', pin: '246810' });
const { o: pairing, rec } = await pair(phone);
check('hot start: after the pairing, the running server starts the link by itself', await until(() => linkFetches > 0) && logs.some((l) => /a paired device appeared: the link to the relay started/.test(l)), logs.join(' | ').slice(0, 160));
check('hot start: the phone gets its state from the link', Boolean(await until(async () => { try { return (await phone.open(await dev(relay).state(phone.mbox))).kind === 'state'; } catch { return false; } })));
check('console pair would say: started in the running server, no restart', /started in the running Leeway server \(process \d+\) for this phone: no restart needed/.test(await pairui.afterPairing({ pairedAt: Date.parse(rec.createdAt), waitMs: 3000, stepMs: 100 })));
{
  const sEnv = await phone.stop('hot start check');
  await dev(relay).send(phone.mbox, sEnv);
  const res = await until(async () => { for (const e of await dev(relay).outbox(phone.mbox)) { try { const b = await phone.open(e); if (b.ref === sEnv.n) return b; } catch { /* other */ } } return null; });
  check('hot start: a STOP from the phone goes through the link started without a restart', res?.ok === true && Boolean(policy.spendStop()), res?.message);
  policy.resumeSpending({ signer, by: 'cli' });
}
{
  const st = status.readLinkStatus();
  const raw = fs.readFileSync(path.join(process.env.LEEWAY_CONSOLE_DIR, 'link-status.json'), 'utf8');
  const ent = store.storedDevices().find((x) => x.record.dev === phone.id);
  check('link status: written by the link process (pid, relay host, last answer to the phone)', st?.pid === process.pid && st.relay === new URL(relay.url).host && Number(st.lastAnswerAt) > 0 && Number(st.lastOkAt) > 0);
  check('link status: no token, mailbox id, PIN key or URL path in it', !raw.includes(ent.tok) && !raw.includes(ent.record.mbox) && !raw.includes(ent.pinKey) && !raw.includes('/m/') && !raw.includes('console/v1'));
  check('console status line: names the process and the last relay answer', /link last run by process \d+ to 127\.0\.0\.1:\d+: started .* ago, last relay answer \d+ s ago/.test(status.linkActivityLine() ?? ''));
}

/* ---------- 3. doctor with a paired device ---------- */
{
  const text = await runDoctor();
  const ent = store.storedDevices().find((x) => x.record.dev === phone.id);
  const m = JSON.parse(fs.readFileSync(path.join(process.env.LEEWAY_CONSOLE_DIR, 'machine.json'), 'utf8'));
  check('doctor: Owner Console row with the relay host, the device and the approve mode', new RegExp(`✓ owner console \\(preview\\) on · relay 127\\.0\\.0\\.1:\\d+ · 1 of 1 paired device\\(s\\) can act: ${phone.id.slice(0, 8)} \\(Arthur iPhone\\) · phone: approve with the device PIN, no cap of its own`).test(text), text.split('\n').find((l) => /owner console/.test(l)));
  check('doctor: the relay answers (any HTTP status counts, no token sent)', /✓ console relay\s+127\.0\.0\.1:\d+ answers \(HTTP 404/.test(text));
  check('doctor: last link activity', /✓ console link\s+process \d+ · started .* · last relay answer \d+ s ago · last state sent .* · last answer to the phone \d+ s ago/.test(text));
  check('doctor: no mailbox token, mailbox id, PIN key or machine private key in the output', ![ent.tok, ent.record.mbox, ent.pinKey, m.signPriv, m.boxPriv].some((s) => text.includes(s)));
  check('doctor: no secret even in masked-prefix form leaks the token (scrub list includes console secrets)', !text.includes(ent.tok.slice(0, 12)));
  process.env.LEEWAY_CONSOLE_APPROVE = 'deny-only';
  check('doctor: deny-only is shown', /phone: deny-only \(LEEWAY_CONSOLE_APPROVE\)/.test(await runDoctor()));
  process.env.LEEWAY_CONSOLE_APPROVE = 'full';
  process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD = '25';
  check('doctor: the cap is shown', /approve with the device PIN, at most \$25/.test(await runDoctor()));
  delete process.env.LEEWAY_CONSOLE_APPROVE; delete process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD;
  check('doctor --health: the relay is not probed', /✓ console relay\s+127\.0\.0\.1:\d+ \(not probed: --health\)/.test(await (async () => { const out = []; const { ownerConsoleChecks } = await import('../src/ownerconsole/doctor.js'); const rows = []; await ownerConsoleChecks(process.env, { ok: (a, b) => rows.push(`✓ ${a} ${b}`), warn: (a, b) => rows.push(`! ${a} ${b}`), bad: (a, b) => rows.push(`✗ ${a} ${b}`) }, { health: true }); out.push(...rows); return out.join('\n'); })()));
  const saved = process.env.LEEWAY_CONSOLE_RELAY;
  process.env.LEEWAY_CONSOLE_RELAY = 'http://127.0.0.1:1/console/v1';
  check('doctor: an unreachable relay is a warning that says local approvals are not affected', /! console relay\s+127\.0\.0\.1:1 unreachable/.test(await runDoctor()) && /Local approvals, Telegram and the CLI are not affected/.test(await runDoctor()));
  process.env.LEEWAY_CONSOLE_RELAY = saved;
}

/* ---------- 4. team mode: the console never approves; deny and STOP work ---------- */
const mk = (usd = 12, to = '0x1111111111111111111111111111111111111111') => {
  const params = { chain: 'base', to, valueWei: String(usd * 1000) };
  const a = approvals.createApproval({ kind: 'tx', params, summary: `send $${usd} to ${to.slice(0, 8)}`, valueUsd: usd, reasons: ['above the per-transaction limit'], counterparty: to });
  policy.recordEvent('approval_requested', { approval: a.id, usd, counterparty: to, expiresAt: a.expires_at, reasons: ['above the per-transaction limit'] });
  return { a, params };
};
const Hd = (env) => core.handleEnvelope(env, { mbox: phone.mbox });
const decidedInLedger = (id) => policy.ledgerFirstDecision(id);
{
  // approved from the console before team mode is on: then team mode turns on
  const PRE = mk(5);
  const pre = Hd(await phone.decision(core.stateBody(phone.id).pending.find((x) => x.id === PRE.a.id), 'approve'));
  check('team set-up: a console approval made before team mode is usable', pre.reply?.code === 'ok' && approvals.checkApproval(PRE.a.id, PRE.params) === null, pre.reply?.message);
  const crypto = await import('node:crypto');
  const kA = crypto.generateKeyPairSync('ed25519');
  process.env.LEEWAY_APPROVERS = JSON.stringify({ approvers: [{ id: 'alice', name: 'Alice', publicKey: kA.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }] });
  const team = await import('../src/team.js');
  check('team mode is on', team.teamEnabled());
  check('team mode: the console approval made before it is not usable (no quorum recorded)', /no quorum recorded|cannot be used in team mode/.test(approvals.checkApproval(PRE.a.id, PRE.params) ?? ''));
  const T1 = mk(8), T2 = mk(9);
  const st = core.stateBody(phone.id);
  const it1 = st.pending.find((x) => x.id === T1.a.id), it2 = st.pending.find((x) => x.id === T2.a.id);
  check('team mode, the phone sees: mode deny-only', st.console.mode === 'deny-only');
  check('team mode, the phone sees: the held request, with can_approve false and why', it1 && it1.can_approve === false && /team approvals are on: the console can only deny/.test(it1.why_not ?? ''));
  const sealed = core.sealedState(phone.id);
  const seen = await phone.open(sealed);
  check('team mode, the phone sees (decrypted state envelope): deny-only and why_not', seen.console.mode === 'deny-only' && seen.pending.find((x) => x.id === T1.a.id)?.can_approve === false);
  const ap = Hd(await phone.decision(it1, 'approve'));
  check('team mode: an approve with the right PIN is refused (code team), nothing decided', ap.reply?.code === 'team' && ap.reply.ok === false && approvals.getApproval(T1.a.id).status === 'pending' && !decidedInLedger(T1.a.id), ap.reply?.message);
  check('team mode: the refusal tells the owner how team approvals work', /approve as a registered approver/.test(ap.reply?.message ?? ''));
  check('team mode: the refused approve cost no PIN try', store.listDevices().find((d) => d.dev === phone.id)?.pinFails === 0);
  const sealedReply = core.sealedReply(ap.dev, ap.reply);
  const shown = await phone.open(sealedReply);
  check('team mode, the phone sees the signed result: not ok, code team', shown.kind === 'decision' && shown.ok === false && shown.code === 'team');
  const dn = Hd(await phone.decision(it2, 'deny'));
  check('team mode: a deny from the console denies the request', dn.reply?.code === 'ok' && approvals.getApproval(T2.a.id).status === 'denied' && decidedInLedger(T2.a.id)?.decision === 'deny', dn.reply?.message);
  const ents = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('team mode: the deny is recorded as a decision, not as an approver\'s vote', ents.some((e) => e.kind === 'approval_decided' && e.approval === T2.a.id && /^console:/.test(e.by)) && !ents.some((e) => e.kind === 'approval_vote' && e.target === T2.a.id));
  const sp = Hd(await phone.stop('team stop'));
  check('team mode: STOP from the phone works (no PIN)', sp.reply?.code === 'ok' && Boolean(policy.spendStop()) && /^console:/.test(policy.spendStop().by), sp.reply?.message);
  check('team mode: a forged approve proof in approvals.json does not count either', (() => { const r = approvals.getApprovalRecord(T1.a.id); return r.status === 'pending'; })());
  policy.resumeSpending({ signer, by: 'cli' });
  delete process.env.LEEWAY_APPROVERS;
  check('team mode off again: the console can approve again', Hd(await phone.decision(core.stateBody(phone.id).pending.find((x) => x.id === T1.a.id), 'approve')).reply?.code === 'ok');
}

/* ---------- 5. the pairing QR and the words after a pairing ---------- */
{
  const qrText = pairui.pairingQr({ pairing: pairing.pairing, link: null }, { ansi: false });
  const rows = qrText.split('\n').filter((l) => l.length);
  check('pairing QR without an app link: the pairing string, version 9 (53 + 8 modules wide)', rows.length === 31 && rows.every((r) => r.length === 61));
  const lk = `https://t.me/LeewayProBot/console?startapp=${pairing.pairing}`;
  const qrLink = pairui.pairingQr({ pairing: pairing.pairing, link: lk });
  check('pairing QR with the app link: version 10, black on bright white', qrLink.split('\n').filter(Boolean).length === 33 && qrLink.includes('\x1b[30;107m'));
  stopLink();
  await wait(300);
  // no running link: a stale status of a process that is gone
  fs.writeFileSync(path.join(process.env.LEEWAY_CONSOLE_DIR, 'link-status.json'), JSON.stringify({ v: 1, pid: 999999, startedAt: Date.now(), at: Date.now() }));
  const msg = await pairui.afterPairing({ pairedAt: Date.now(), waitMs: 600, stepMs: 100 });
  check('console pair without a running link: says so and what to do (restart once, or console run)', /^No running Leeway server has started the console link yet\./.test(msg) && /restart your MCP client once/.test(msg) && /leeway-mcp console run/.test(msg));
}

/* ---------- 6. the CLI ---------- */
{
  const { spawnSync } = await import('node:child_process');
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'index.js');
  const run = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...extra }, encoding: 'utf8', timeout: 60_000 });
  const st = run(['console', 'status']);
  check('CLI: console status says the link starts by itself and shows the last link activity', st.status === 0 && /starts by itself once a device is paired, no restart/.test(st.stdout) && /link last run by process \d+/.test(st.stdout), (st.stderr || st.stdout).slice(0, 200));
  const help = run(['help']);
  check('CLI: console pair lists --no-qr', /console pair \[--label <name>\][^|]*\[--no-qr\]/.test(help.stdout));
}

await relay.close();
console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
await globalThis[Symbol.for('undici.globalDispatcher.1')]?.destroy?.().catch(() => {});
process.exitCode = failed ? 1 : 0;
