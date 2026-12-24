// Red team of the Owner Console (preview, 1.10): proofs of concept against ownerconsole/*.js, each as a check that fails on
// the reviewed commit (79af557a) and passes with its fix. Offline: loopback mock relays on 127.0.0.1 and the WebCrypto-only
// simulated phone (test/owner-console-phone.js). Findings: docs in the red team report (RT-C1 .. RT-C8).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-rt-'));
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
const { Phone, b64u: pb64u } = await import('./owner-console-phone.js');

/* ---------- a mock relay (PROTOCOL 3) with knobs for hostile behaviour ---------- */
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
function mockRelay() {
  const pairs = new Map(), boxes = new Map();
  let cur = 0;
  const r = { inboxGets: 0, instant: false, inboxOverride: null };
  const box = (mbox) => { if (!boxes.has(mbox)) boxes.set(mbox, { inbox: [], outbox: [], state: null, tokenHash: null }); return boxes.get(mbox); };
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const u = new URL(req.url, 'http://x');
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)); };
    const p = u.pathname;
    const auth = (mbox) => { const b = boxes.get(mbox); return b && b.tokenHash === sha(String(req.headers.authorization ?? '').replace(/^Bearer /, '')); };
    if (req.method === 'POST' && p === '/console/v1/pair/open') { pairs.set(body.pair, { mbox: body.mbox, claimed: false }); box(body.mbox).tokenHash = body.tokenHash; return send(200, { ok: true }); }
    let m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)\/(inbox|state|outbox)$/.exec(p);
    if (m) {
      if (!auth(m[1])) return send(403, { error: 'token' });
      const b = box(m[1]);
      if (m[2] === 'inbox' && req.method === 'GET') {
        r.inboxGets++;
        if (r.inboxOverride) return send(200, r.inboxOverride());
        const after = Number(u.searchParams.get('after') ?? 0);
        const until = r.instant ? 0 : Date.now() + Math.min(Number(u.searchParams.get('wait') ?? 0), 1) * 1000;
        while (!b.inbox.some((x) => x.cursor > after) && Date.now() < until) await sleep(30);
        const items = b.inbox.filter((x) => x.cursor > after);
        return send(200, { items: items.map((x) => ({ cursor: String(x.cursor), env: x.env })), cursor: String(items.length ? items.at(-1).cursor : after) });
      }
      if (m[2] === 'state' && req.method === 'PUT') { b.state = body.env; return send(200, { ok: true }); }
      if (m[2] === 'outbox' && req.method === 'POST') { b.outbox.push({ cursor: ++cur, env: body.env }); return send(200, { ok: true }); }
    }
    m = /^\/console\/v1\/m\/([A-Za-z0-9_-]+)$/.exec(p);
    if (m && req.method === 'DELETE') { if (!auth(m[1])) return send(403, { error: 'token' }); boxes.delete(m[1]); return send(200, { ok: true }); }
    if (req.method === 'POST' && p === '/dev/pair/claim') { const pr = pairs.get(body.pair); if (!pr || pr.claimed) return send(409, { error: 'pair' }); pr.claimed = true; box(pr.mbox).inbox.push({ cursor: ++cur, env: body.env }); return send(200, { mbox: pr.mbox }); }
    send(404, { error: 'route' });
  });
  r.boxes = boxes;
  r.inject = (mbox, env) => box(mbox).inbox.push({ cursor: ++cur, env });
  r.outbox = (mbox) => box(mbox).outbox.map((x) => x.env);
  r.listen = () => new Promise((ok) => srv.listen(0, '127.0.0.1', () => { r.url = `http://127.0.0.1:${srv.address().port}`; ok(r); }));
  r.close = () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); });
  return r;
}
const relay = await mockRelay().listen();
process.env.LEEWAY_CONSOLE_RELAY = `${relay.url}/console/v1`;

const PASS = 'correct horse battery';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);

// the phone's relay calls (pairing v2): claim over HTTP, the outbox and the inbox in process
const rc = {
  claim: async (pair, env) => (await fetch(`${relay.url}/dev/pair/claim`, { method: 'POST', body: JSON.stringify({ pair, env }), headers: { 'content-type': 'application/json', connection: 'close' } })).json(),
  outbox: async (mbox) => relay.outbox(mbox),
  send: async (mbox, env) => { relay.inject(mbox, env); return { ok: true }; },
};
// pairs `phone`; with no `approve` in opts the rule is completePairing's default (deny-only since pairing v2)
async function pair(phone, opts = {}) {
  const o = await link.openPairing({ label: null });
  await phone.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS: 1 });
  hp.catch(() => {});
  const { mbox, code } = await phone.pairThrough(rc);
  const h = await hp;
  const rec = await link.completePairing(h, { code, signer, ...opts });
  phone.mbox = mbox;
  return rec;
}
const mk = (usd = 12, to = '0x1111111111111111111111111111111111111111') => {
  const params = { chain: 'base', to, valueWei: String(usd * 1000) + String(Math.random()).slice(2, 8) };
  const a = approvals.createApproval({ kind: 'tx', params, summary: `send $${usd} to ${to.slice(0, 8)}`, valueUsd: usd, reasons: ['above the per-transaction limit'], counterparty: to });
  policy.recordEvent('approval_requested', { approval: a.id, usd, counterparty: to, expiresAt: a.expires_at, reasons: ['above the per-transaction limit'] });
  return { a, params };
};
const { contentDigest } = await import('../src/decisions.js');
// the pending item as the state lists it, or (already decided) built from the stored record
const itemOf = (phone, id) => core.stateBody(phone.id).pending.find((x) => x.id === id) ?? ((r) => ({ id, params_hash: r.paramsHash, c: contentDigest(r) }))(approvals.getApprovalRecord(id));
const H = (phone, env) => core.handleEnvelope(env, { mbox: phone.mbox });
const resume = () => { if (policy.spendStop()) policy.resumeSpending({ signer, by: 'cli' }); };

/* ---------- RT-C1: the approve mode and cap are env-only, not anchored in anything the owner signed ---------- */
// The owner pairs with LEEWAY_CONSOLE_APPROVE=deny-only (he does not want to trust the Mini App host with approvals, R1).
// An agent on the same OS user edits the MCP client config env (drops the setting, or sets full / a high cap) and restarts
// the server. Nothing the owner signed records his choice, so the phone (or altered Mini App code) can approve again.
process.env.LEEWAY_CONSOLE_APPROVE = 'deny-only';
let phone = await Phone.create({ label: 'Owner phone', pin: '246810' });
const rec = await pair(phone);
{
  const A = mk(12);
  check('RT-C1 setup: paired in deny-only, approve refused', H(phone, await phone.decision(itemOf(phone, A.a.id), 'approve')).reply?.code === 'mode');
  // the agent "edits the env and restarts": the setting is gone
  delete process.env.LEEWAY_CONSOLE_APPROVE;
  const st = core.stateBody(phone.id);
  check('RT-C1: after the agent drops LEEWAY_CONSOLE_APPROVE the state still says deny-only (anchored in the signed enrollment)', st.console.mode === 'deny-only' && itemOf(phone, A.a.id).can_approve === false, `mode ${st.console.mode}`);
  const r = H(phone, await phone.decision(itemOf(phone, A.a.id), 'approve'));
  check('RT-C1: approve after the agent dropped deny-only is still refused', r.reply?.code === 'mode' && approvals.getApproval(A.a.id).status === 'pending', `${r.reply?.code}: ${r.reply?.message}`);
  // loosening needs the owner key: an unsigned edit of devices.json breaks the record signature (device can no longer act)
  store.updateDevices((d) => { for (const x of d.devices) if (x.record.dev === phone.id) x.record.approve = 'full'; });
  check('RT-C1: an agent editing the anchored mode in devices.json voids the device (owner signature breaks)', /not signed with the owner key/.test(store.listDevices().find((x) => x.dev === phone.id)?.problem ?? ''));
  store.updateDevices((d) => { for (const x of d.devices) if (x.record.dev === phone.id) x.record.approve = rec.approve; });
  check('RT-C1: restored record acts again', !store.listDevices().find((x) => x.dev === phone.id)?.problem);
  // a record signed without a rule (or with one Leeway never writes) is deny-only
  check('RT-C1: an enrollment record without an approve rule counts as deny-only', store.approveSetting({ record: { dev: 'x' } }).mode === 'deny-only' && store.approveSetting({ record: { approve: 'full', maxCents: -1 } }).mode === 'deny-only');
  // the owner loosens it on purpose: he pairs again with the rule he wants (owner passphrase) and revokes the old device
  const phoneB = await Phone.create({ label: 'Owner phone', pin: '246810' });
  const recB = await pair(phoneB, { approve: { mode: 'full', maxUsd: 50 } });
  core.revokeDevice(phone.id, 'paired again');
  phone = phoneB;
  check('RT-C1: the new enrollment carries the rule the owner signed (full, $50)', recB.approve === 'full' && recB.maxCents === 5000 && owner.verifyProof(store.deviceRecordPayload(recB), store.storedDevices().find((x) => x.record.dev === phoneB.id).proof));
  const ok = H(phone, await phone.decision(itemOf(phone, A.a.id), 'approve'));
  check('RT-C1: after the owner signs full + $50 cap, the $12 approve works and is usable', ok.reply?.code === 'ok' && approvals.checkApproval(A.a.id, A.params) === null, ok.reply?.message);
  // the env still tightens at once (no passphrase needed to take power away)
  process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD = '5';
  check('RT-C1: the env cap still tightens the anchored one (approval above $5 now unusable)', approvals.checkApproval(A.a.id, A.params) !== null);
  delete process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD;
  const B = mk(80);
  process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD = '1000';
  check('RT-C1: an env cap above the anchored $50 does not raise it ($80 refused)', H(phone, await phone.decision(itemOf(phone, B.a.id), 'approve')).reply?.code === 'cap');
  delete process.env.LEEWAY_CONSOLE_APPROVE_MAX_USD;
  check('RT-C1: the state shows the anchored cap', core.stateBody(phone.id).console.approve_max_usd === 50);
}

/* ---------- RT-C2: a relay that answers the long-poll at once spins the link (CPU and disk in the MCP server process) ---------- */
{
  relay.instant = true;
  relay.inboxGets = 0;
  const ac = new AbortController();
  const run = link.runLink({ waitS: 20, signal: ac.signal, refreshMs: 60_000 });
  await sleep(2000);
  ac.abort();
  await run;
  relay.instant = false;
  check('RT-C2: a relay answering the 20 s long-poll at once does not make the link spin (at most a few polls in 2 s)', relay.inboxGets <= 4, `${relay.inboxGets} inbox polls in 2 s`);
}

/* ---------- RT-C3: a STOP behind more than 50 queued commands is skipped for good ---------- */
{
  resume();
  const before = relay.outbox(phone.mbox).length;
  for (let i = 0; i < 55; i++) relay.inject(phone.mbox, await phone.seal('ping', {}, {}));
  const sEnv = await phone.stop('behind a queue');
  relay.inject(phone.mbox, sEnv);
  const ac = new AbortController();
  const run = link.runLink({ waitS: 1, signal: ac.signal, refreshMs: 60_000 });
  for (let i = 0; i < 50 && !policy.spendStop(); i++) await sleep(100);
  // the second batch (pings 51-55) comes one link round later: wait for its answers (up to 15 s on a loaded machine)
  for (let i = 0; i < 150 && relay.outbox(phone.mbox).length < before + 56; i++) await sleep(100);
  await sleep(300);
  ac.abort();
  await run;
  check('RT-C3: a STOP queued behind 55 pings is handled (stops first across the whole batch, nothing skipped)', Boolean(policy.spendStop()) && /^console:/.test(policy.spendStop()?.by ?? ''));
  const opened = [];
  for (const e of relay.outbox(phone.mbox)) { try { opened.push(await phone.open(e)); } catch { /* state etc. */ } }
  check('RT-C3: every queued ping got an answer (the cursor did not jump past unhandled items)', opened.filter((b) => b.kind === 'ping').length >= 55, `${opened.filter((b) => b.kind === 'ping').length} ping answers`);
  resume();
}

/* ---------- RT-C4: the PIN lockout relies on the revocation being written ---------- */
{
  const C = mk(7);
  const ledgerFile = policy.stateFiles.ledgerLog;
  // the ledger cannot be appended to for a while (disk full, a lock held, a read-only file): the revocation fails
  fs.chmodSync(ledgerFile, 0o444);
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push(H(phone, await phone.decision(itemOf(phone, C.a.id), 'approve', { pin: '000000' })).reply?.code);
  // and while the ledger is still read-only, the right PIN: before the fix the answer differs (refused, not pin): an oracle
  const oracle = H(phone, await phone.decision(itemOf(phone, C.a.id), 'approve')).reply?.code;
  fs.chmodSync(ledgerFile, 0o644);
  check('RT-C4: after 5+ wrong PINs the right PIN is no oracle (same "pin" answer while locked)', oracle === 'pin', `answer ${oracle}`);
  const r = H(phone, await phone.decision(itemOf(phone, C.a.id), 'approve'));
  check('RT-C4: after 7 wrong PINs (revocation could not be written) the right PIN does not approve', r.reply?.code !== 'ok' && approvals.getApproval(C.a.id).status === 'pending', `${codes.join(',')} then ${r.reply?.code}`);
  check('RT-C4: the revocation is written once the ledger can be appended to again', policy.ledgerConsole().revoked.has(phone.id));
}

/* ---------- second phone for the rest ---------- */
const phone2 = await Phone.create({ label: 'Second phone', pin: '135790' });
await pair(phone2, { approve: { mode: 'full', maxUsd: null } });

/* ---------- RT-C5: team settings that do not load leave the console approving (decision links are deny-only there) ---------- */
{
  const D = mk(9);
  process.env.LEEWAY_QUORUM = 'any:2';
  const r = H(phone2, await phone2.decision(itemOf(phone2, D.a.id), 'approve'));
  check('RT-C5: with LEEWAY_QUORUM set but no approver registry, the console cannot approve (fail closed, like decision links)', r.reply?.code === 'team' && approvals.getApproval(D.a.id).status === 'pending', `${r.reply?.code}: ${r.reply?.message}`);
  check('RT-C5: ... and the state says deny-only', core.stateBody(phone2.id).console.mode === 'deny-only');
  check('RT-C5: ... deny still works', H(phone2, await phone2.decision(itemOf(phone2, D.a.id), 'deny')).reply?.code === 'ok');
  delete process.env.LEEWAY_QUORUM;
  // a registry that is set (team mode proper): approve refused, deny works
  process.env.LEEWAY_APPROVERS = '[]';
  const E = mk(3);
  check('team mode (registry set): console approve refused', H(phone2, await phone2.decision(itemOf(phone2, E.a.id), 'approve')).reply?.code === 'team');
  check('team mode (registry set): console deny works', H(phone2, await phone2.decision(itemOf(phone2, E.a.id), 'deny')).reply?.code === 'ok' && approvals.getApproval(E.a.id).status === 'denied');
  const s = H(phone2, await phone2.stop('team stop'));
  check('team mode: console STOP works', s.reply?.code === 'ok' && Boolean(policy.spendStop()));
  delete process.env.LEEWAY_APPROVERS;
  resume();
}

/* ---------- RT-C6: a stale-forever link lease (an agent writes one far in the future) keeps the link off for good ---------- */
{
  const leaseFile = path.join(process.env.LEEWAY_CONSOLE_DIR, 'link.lease');
  fs.writeFileSync(leaseFile, JSON.stringify({ owner: 'someone-else', pid: 1, until: Date.now() + 10 * 365 * 24 * 3600_000 }));
  check('RT-C6: a lease dated years ahead does not hold the link off', store.takeLease('me') === true);
  store.dropLease('me');
  fs.writeFileSync(leaseFile, JSON.stringify({ owner: 'someone-else', pid: 1, until: Date.now() + 20_000 }));
  check('a live lease of another process is still respected', store.takeLease('me') === false);
  fs.rmSync(leaseFile, { force: true });
}

/* ---------- hostile relay responses: nothing crashes or wedges ---------- */
{
  const deep = '['.repeat(200_000) + ']'.repeat(200_000);
  relay.inboxOverride = () => `{"items":[{"cursor":"1","env":${deep}}],"cursor":"x"}`;
  const lines = [];
  const ac = new AbortController();
  const run = link.runLink({ waitS: 1, signal: ac.signal, log: (l) => lines.push(l) });
  await sleep(1200);
  relay.inboxOverride = () => ({ items: Array.from({ length: 5000 }, (_, i) => ({ cursor: String(i), env: { t: 'leeway-console', v: 1, kind: 'stop', from: phone2.id, to: 'x'.repeat(22), seq: 1, iat: 1, exp: 2, n: 'A'.repeat(22), epk: 'A'.repeat(87), iv: 'A'.repeat(16), ct: 'AA', sig: 'A'.repeat(86) } })), cursor: 'z' });
  await sleep(1200);
  relay.inboxOverride = () => ({ items: 'not an array', cursor: { evil: true } });
  await sleep(1200);
  ac.abort();
  const r = await run;
  relay.inboxOverride = null;
  check('hostile relay: deep JSON, 5000 junk items, wrong types: the link survives and returns', r.started === true, lines.slice(0, 3).join(' | ').slice(0, 200));
  // slowloris: headers at once, then one byte a second: the call ends at its timeout
  const slow = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); const t = setInterval(() => res.write(' '), 200); res.on('close', () => clearInterval(t)); });
  await new Promise((ok) => slow.listen(0, '127.0.0.1', ok));
  const t0 = Date.now();
  let err = '';
  try { await link.relayCall(`http://127.0.0.1:${slow.address().port}`, 'GET', '/x', { timeoutMs: 700 }); } catch (e) { err = e.name || e.message; }
  check('slowloris relay: a trickling body ends at the timeout', Date.now() - t0 < 3000 && err !== '', `${Date.now() - t0} ms, ${err}`);
  slow.closeAllConnections?.(); slow.close();
  // a response larger than the cap
  const big = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('"' + 'a'.repeat(3 * 1024 * 1024) + '"'); });
  await new Promise((ok) => big.listen(0, '127.0.0.1', ok));
  let berr = '';
  try { await link.relayCall(`http://127.0.0.1:${big.address().port}`, 'GET', '/x', { timeoutMs: 5000 }); } catch (e) { berr = e.message; }
  check('oversized relay response: refused', /too large/.test(berr), berr);
  big.closeAllConnections?.(); big.close();
}

/* ---------- RT-C8: pairing a phone key that was revoked enrolls a device that can never act, and says "Paired" ---------- */
{
  // the first phone (revoked in RT-C4) says hello again with the same keys (a Mini App that kept its keys)
  const o = await link.openPairing({ label: null });
  await phone.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS: 1 });
  hp.catch(() => {});
  const { code } = await phone.pairThrough(rc);
  const h = await hp;
  let threw = '';
  try { await link.completePairing(h, { code, signer }); } catch (e) { threw = e.message; }
  check('RT-C8: pairing a revoked phone key is refused with a clear message (not a silent dead device)', /revoked/.test(threw), threw || 'enrolled');
}

/* ---------- RT-C7: a STOP from the phone while the ledger fails verification ---------- */
{
  resume();
  const ledgerFile = policy.stateFiles.ledgerLog;
  const lines = fs.readFileSync(ledgerFile, 'utf8').split('\n').filter(Boolean);
  const mid = lines.length - 1;
  const e = JSON.parse(lines[mid]); e.by = `${e.by ?? ''}x`; lines[mid] = JSON.stringify(e);
  fs.writeFileSync(ledgerFile, `${lines.join('\n')}\n`);
  check('RT-C7 setup: the ledger fails verification', policy.verifyLedger().ok === false);
  let cli = null;
  try { cli = policy.stopSpending({ by: 'cli', reason: 'cli stop on a broken ledger' }); } catch (x) { cli = { error: x.message }; }
  check('RT-C7 setup: the terminal stop works on a broken ledger', Boolean(cli?.seq), JSON.stringify(cli).slice(0, 160));
  resume();
  const s = H(phone2, await phone2.stop('ledger looks wrong'));
  check('RT-C7: a STOP from the phone works while the ledger fails verification (it only takes power away)', s.reply?.code === 'ok' && /^console:/.test(policy.spendStop()?.by ?? ''), s.drop ?? s.reply?.message);
  check('RT-C7: ... and its answer can be sealed for the phone', Boolean(s.reply) && core.sealedReply(phone2.id, s.reply) !== null);
  const F = mk(2);
  const d = H(phone2, await phone2.decision({ id: F.a.id, params_hash: 'x', c: 'y' }, 'approve'));
  check('RT-C7: approvals from the phone stay refused while the ledger fails verification', d.reply?.code !== 'ok', d.drop ?? d.reply?.code);
}

console.log(`\n${passed} passed, ${failed} failed`);
await relay.close();
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
await globalThis[Symbol.for('undici.globalDispatcher.1')]?.destroy?.().catch(() => {});
process.exitCode = failed ? 1 : 0;
