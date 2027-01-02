// Passkey (WebAuthn) approvals, preview (LEEWAY_PASSKEY=preview): passkeys.js, webauthn.js, the decision-link page.
// Offline. A software authenticator built here (ES256 and EdDSA keys generated in the test) makes valid and invalid
// registrations and assertions; nothing talks to a browser or a real authenticator.
// Covers: enrollment (one-time link, the code typed back, owner-key signature, the ledger first); the happy path (page,
// assertion, approval, ledger entry with the credential id hash and counter, single use, exact parameters); every refusal
// the design lists (wrong challenge, RP ID, origin, type, flags; a replayed assertion; a counter that went back; an expired
// challenge or approval; a revoked or unknown credential; an assertion for another approval; team mode); with an owner key
// the passkey proof is verified again when the approval is used (edited approvals.json, revoked passkey, preview off);
// with the preview off nothing changes (no button, no script, the POST ignores passkey fields, /passkey/enroll is 404).
// 1.5.0: owner-signed revocations (red team N-1: forged, moved, replayed, unsigned and legacy entries, the passkeys.json
// copy, doctor rows) and the stored-proof checks at use time (NEW-3: the recorded nonce, the counter floor and counter).
// 1.4.0 (owner key first): without an owner key a passkey approves only with the LEEWAY_UNKEYED_OWNER opt-out. The opt-out
// is read once at start, so this process sets it: the "no owner key" sections test the unkeyed behaviour, and once an
// owner key is on it changes nothing. The default (no opt-out, no owner key) runs in a child of this file (--no-opt-out):
// the page offers no passkey and decide() refuses a valid passkey assertion.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_MODE = process.argv.includes('--no-opt-out');
const startEnv = { ...process.env };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-passkeys-'));
if (DEFAULT_MODE) delete process.env.LEEWAY_UNKEYED_OWNER;
else process.env.LEEWAY_UNKEYED_OWNER = 'agent-can-approve';
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_DECISION_LINK_TTL_MIN', 'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_APPROVAL_WEBHOOK']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'),
  LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'), LEEWAY_PASSKEY: 'preview', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const decisions = await import('../src/decisions.js');
const passkeys = await import('../src/passkeys.js');
const webauthn = await import('../src/webauthn.js');
const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const { createApproval, getApproval, getApprovalRecord, consume, decide, approvalsFile, decisionPayload } = await import('../src/approvals.js');
const { doctor } = await import('../src/console.js');

// Every request this file makes goes over a new connection (Connection: close). The decision server runs in this
// process, so a fetch issued right after more than its keepAliveTimeout (5 s) of synchronous work (the F6 and NF-4
// set-ups, the full revocation reads) could reuse an idle socket whose server-side timer fires in the same loop turn:
// the server then destroys it under the request and the fetch fails with ECONNRESET.
const fetch = (url, opts = {}) => globalThis.fetch(url, { ...opts, headers: { ...opts.headers, Connection: 'close' } });
// Work units for the F6 and NF-4 checks (red team AH-1.5): every signature check passkey state makes (owner.js
// verifyProof, passkeys.js counter proofs, webauthn.js assertions) calls crypto.verify on the shared node:crypto object,
// so counting the calls here counts them, also in the decision server (it runs in this process). Counts do not depend on
// how loaded the machine is; wall-clock times are only compared with others taken in this process.
const realVerify = crypto.verify;
let verifies = 0;
crypto.verify = function verify(...args) { verifies++; return realVerify.apply(this, args); };
/** [ms, value, signature verifications] of `fn`. */
const measure = async (fn) => { const v0 = verifies, t = process.hrtime.bigint(); const v = await fn(); return [Number(process.hrtime.bigint() - t) / 1e6, v, verifies - v0]; };
const toMs = (x) => x.toFixed(0);
// Ends the process without process.exit(). Node 24 on Windows can abort at process.exit() with libuv's
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94" while V8 still tiers up
// undici's WebAssembly HTTP parser (llhttp, compiled at the first fetch) on a background thread: the finished job posts
// to the main loop's task handle, which process.exit() is closing. A normal exit drains those tasks first. So: close the
// decision server and fetch's connection pool, set the exit code and let the loop empty.
async function finish(srv) {
  srv.closeAllConnections?.();
  await new Promise((ok) => srv.close(ok));
  await globalThis[Symbol.for('undici.globalDispatcher.1')]?.destroy?.().catch(() => {});
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
  // a handle left open would keep a finished run from ending: say so and end anyway (an unref'd timer fires only then)
  setTimeout(() => { console.error('passkeys.js: open handles kept the process alive 10 s after the last check'); process.exit(process.exitCode || 1); }, 10_000).unref();
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');

/* ---------- a software authenticator ---------- */
const head = (major, n) => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
};
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported');
}
class SoftAuth {
  constructor(alg = -7, { counter = true } = {}) {
    this.alg = alg; this.counter = counter; this.count = 0; this.credId = crypto.randomBytes(32);
    const kp = alg === -7 ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('ed25519');
    this.priv = kp.privateKey;
    const j = kp.publicKey.export({ format: 'jwk' });
    this.cose = alg === -7 ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(j.x, 'base64url')], [-3, Buffer.from(j.y, 'base64url')]]) : new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(j.x, 'base64url')]]);
  }
  authData({ rpId, flags, count, attested = false, cose = this.cose }) {
    const c = Buffer.alloc(4); c.writeUInt32BE(count);
    const parts = [sha256(Buffer.from(rpId)), Buffer.from([flags | (attested ? 0x40 : 0)]), c];
    if (attested) { const l = Buffer.alloc(2); l.writeUInt16BE(this.credId.length); parts.push(Buffer.alloc(16), l, this.credId, cbor(cose)); }
    return Buffer.concat(parts);
  }
  register({ challenge, rpId, origin, flags = 0x05, type = 'webauthn.create', cose, extra = {}, count = 0 }) {
    const cdj = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }));
    const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData({ rpId, flags, count, attested: true, cose })]]));
    return { att: b64u(att), cdj: b64u(cdj) };
  }
  assert({ challenge, rpId, origin, flags = 0x05, type = 'webauthn.get', count, extra = {}, signWith }) {
    const n = count ?? (this.counter ? ++this.count : 0);
    const cdj = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }));
    const ad = this.authData({ rpId, flags, count: n });
    const data = Buffer.concat([ad, sha256(cdj)]);
    const key = signWith ?? this.priv;
    const sig = this.alg === -7 ? crypto.sign('sha256', data, key) : crypto.sign(null, data, key);
    return { id: b64u(this.credId), ad: b64u(ad), cdj: b64u(cdj), sig: b64u(sig) };
  }
}

/* ---------- the decision endpoint on http://localhost:<port> ---------- */
decisions.initDecisionSecret();
const dsrv = await decisions.startDecisionServer({ port: 0 });
const P = dsrv.address().port;
const D = `http://localhost:${P}`; // the base URL (origin and RP ID "localhost")
const H = `http://127.0.0.1:${P}`; // where this test connects
process.env.LEEWAY_DECISION_BASE_URL = D;
const go = (u) => u.replace(D, H);
const tok = (u) => new URL(u).searchParams.get('t');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const params = (n) => ({ kind: 'x402', url: `https://shop.example/item/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '8000000', network: 'base-sepolia' });
const newReq = (n) => createApproval({ kind: 'x402', params: params(n), summary: `Pay 8 USDC to shop.example (item ${n})`, valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'shop.example' });
const editStore = (id, fn) => { const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); fn(db.items.find((x) => x.id === id), db); fs.writeFileSync(approvalsFile, JSON.stringify(db)); };
const ledger = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function openApprove(rec) {
  const l = decisions.decisionLinks(rec.id);
  const r = await fetch(go(l.approve));
  const html = await r.text();
  const m = (re) => re.exec(html)?.[1] ?? null;
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { t: tok(l.approve), session: cookie.split('=')[1] ?? '', html, status: r.status, csp: r.headers.get('content-security-policy') || '', cookie: (r.headers.get('set-cookie') || '').split(';')[0], csrf: m(/name="csrf" value="([^"]+)"/), nonce: m(/name="pk_nonce" value="([^"]+)"/), challenge: m(/data-challenge="([^"]+)"/), rpId: m(/data-rpid="([^"]+)"/), allow: JSON.parse(unesc(m(/data-allow="([^"]+)"/) ?? '[]')) };
}
const postPk = async (pg, a, over = {}) => {
  const r = await fetch(`${H}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: D, Cookie: pg.cookie }, body: new URLSearchParams({ t: pg.t, csrf: pg.csrf, pk_nonce: pg.nonce ?? '', pk_id: a.id, pk_ad: a.ad, pk_cdj: a.cdj, pk_sig: a.sig, ...over }).toString() });
  return { status: r.status, html: await r.text() };
};
// the same check the POST runs, called directly (does not count toward the per-process wrong-attempt budget)
const direct = (pg, rec, a, now = Date.now()) => {
  const r = getApprovalRecord(rec.id);
  return passkeys.verifyApprovalAssertion({ record: r, contentDigest: decisions.contentDigest(r), payloadFor: (u) => decisionPayload(r.id, r.paramsHash, u), form: { nonce: pg.nonce, ...a }, session: pg.session, now });
};
async function enroll(auth, label, { signer = null, mutate = {}, origin = D } = {}) {
  const { url, token } = passkeys.beginEnrollment({ label });
  const g = await fetch(go(url));
  const html = await g.text();
  const challenge = /data-challenge="([^"]+)"/.exec(html)?.[1];
  const reg = auth.register({ challenge, rpId: 'localhost', origin: D, ...mutate });
  const p = await fetch(`${H}/passkey/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin }, body: new URLSearchParams({ t: token, att: reg.att, cdj: reg.cdj }).toString() });
  const ph = await p.text();
  return { status: p.status, html: ph, page: html, pageStatus: g.status, csp: g.headers.get('content-security-policy') || '', code: /class="code">([A-Z0-9-]+)</.exec(ph)?.[1] ?? null, token, url, signer };
}

/* ---------- the default, in the child (--no-opt-out): no owner key and no opt-out ---------- */
if (DEFAULT_MODE) {
  const A = new SoftAuth(-7);
  const en = await enroll(A, 'no key');
  passkeys.confirmEnrollment(en.token, { code: en.code });
  const r = newReq(1), g = await openApprove(r);
  check('default, no owner key: an enrolled passkey (preview on) is active', en.status === 200 && passkeys.activeCredentials().length === 1);
  check('default, no owner key: the approve page can only deny and offers no passkey button, no script, no script-src', g.status === 200 && /a link can only deny/.test(g.html) && g.nonce === null && !/Approve once with a passkey/.test(g.html) && !/<script/.test(g.html) && !/script-src/.test(g.csp));
  // the guard the page mirrors: a valid passkey assertion (challenge minted directly) is refused by decide()
  const rec = getApprovalRecord(r.id), session = 'default-mode-session';
  const ch = passkeys.mintApprovalChallenge({ record: rec, contentDigest: decisions.contentDigest(rec), payloadFor: (u) => decisionPayload(rec.id, rec.paramsHash, u), useMin: 10, linkExp: Date.now() + 10 * 60_000, session });
  const v = direct({ nonce: ch?.nonce, session }, r, A.assert({ challenge: ch?.challenge, rpId: 'localhost', origin: D }));
  let noKey = '';
  try { decide(r.id, 'approve', 'decision-link', { signer: v.signer }); } catch (e) { noKey = e.message; }
  check('default, no owner key: decide() refuses a valid passkey assertion (passkey approvals need an owner key)', v.ok && /passkey approvals need an owner key/.test(noKey) && getApproval(r.id).status === 'pending', noKey || v.error || '');
  await finish(dsrv);
} else { // the rest runs in the parent only (not indented, to keep it readable); the child ends above

/* ---------- webauthn.js unit checks ---------- */
{
  const a = new SoftAuth(-7);
  const ch = crypto.randomBytes(32);
  const reg = (o = {}) => { const r = a.register({ challenge: b64u(ch), rpId: 'localhost', origin: D, ...o }); return () => webauthn.verifyRegistration({ attestationObject: Buffer.from(r.att, 'base64url'), clientDataJSON: Buffer.from(r.cdj, 'base64url'), challenge: ch, rpId: 'localhost', origin: D }); };
  const refused = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
  const good = reg()();
  check('registration: a valid ES256 response gives the SPKI key, alg -7 and flags', good.alg === -7 && good.uv && good.credId.equals(a.credId) && typeof good.publicKey === 'string');
  const e = new SoftAuth(-8);
  const ge = webauthn.verifyRegistration({ attestationObject: Buffer.from(e.register({ challenge: b64u(ch), rpId: 'localhost', origin: D }).att, 'base64url'), clientDataJSON: Buffer.from(e.register({ challenge: b64u(ch), rpId: 'localhost', origin: D }).cdj, 'base64url'), challenge: ch, rpId: 'localhost', origin: D });
  check('registration: a valid EdDSA response gives alg -8', ge.alg === -8);
  check('registration refused: wrong challenge', refused(reg({ challenge: b64u(crypto.randomBytes(32)) }), /challenge/));
  check('registration refused: wrong origin', refused(reg({ origin: 'https://evil.example' }), /origin/));
  check('registration refused: wrong RP ID', refused(reg({ rpId: 'evil.example' }), /RP ID/));
  check('registration refused: no user verification (UP only)', refused(reg({ flags: 0x01 }), /user verification/));
  check('registration refused: no user presence', refused(reg({ flags: 0x04 }), /user presence/));
  check('registration refused: an assertion type (webauthn.get)', refused(reg({ type: 'webauthn.get' }), /type/));
  check('registration refused: an embedded (cross-origin) ceremony', refused(reg({ extra: { crossOrigin: true } }), /cross-origin/) && refused(reg({ extra: { topOrigin: 'https://evil.example' } }), /cross-origin/));
  check('registration refused: RS256 (COSE -257) and ES256 on another curve', refused(reg({ cose: new Map([[1, 3], [3, -257], [-1, Buffer.alloc(256, 1)], [-2, Buffer.from([1, 0, 1])]]) }), /not supported/) && refused(reg({ cose: new Map([[1, 2], [3, -7], [-1, 2], [-2, Buffer.alloc(48, 1)], [-3, Buffer.alloc(48, 1)]]) }), /P-256/));
  check('CBOR: indefinite lengths, tags, floats and trailing bytes are refused', refused(() => webauthn.cborDecode(Buffer.from([0x5f, 0x41, 0x00, 0xff])), /indefinite/) && refused(() => webauthn.cborDecode(Buffer.from([0xc2, 0x40])), /tag/) && refused(() => webauthn.cborDecode(Buffer.from([0xf9, 0x3c, 0x00])), /refused/) && refused(() => webauthn.parseAuthData(Buffer.concat([a.authData({ rpId: 'localhost', flags: 5, count: 1 }), Buffer.from([0])])), /trailing/));
  check('base64url: padding, other alphabets and non-canonical encodings are refused', refused(() => webauthn.fromB64u('AAA='), /base64url/) && refused(() => webauthn.fromB64u('AA+/'), /base64url/) && refused(() => webauthn.fromB64u('AB'), /canonical/));
}

/* ---------- with the preview off: nothing changes ---------- */
process.env.LEEWAY_PASSKEY = '';
const r0 = newReq(0);
const g0 = await openApprove(r0);
const enroll404 = await fetch(`${H}/passkey/enroll?t=${'A'.repeat(43)}`);
let beginOff = '';
try { passkeys.beginEnrollment({ label: 'x' }); } catch (e) { beginOff = e.message; }
check('preview off: the approve page has no passkey button, no script, and the usual CSP (no script-src)', g0.status === 200 && g0.nonce === null && !/<script/.test(g0.html) && !/script-src/.test(g0.csp) && /Confirm: approve once/.test(g0.html));
check('preview off: /passkey/enroll is 404 and enrollment refuses to start', enroll404.status === 404 && /preview/.test(beginOff));
const doctorOff = []; await doctor({ env: process.env, out: (l) => doctorOff.push(l) });
check('preview off: doctor shows no passkey row', doctorOff.length > 5 && !/^\s*[✓!✗] passkey/m.test(doctorOff.join('\n')));
process.env.LEEWAY_PASSKEY = 'preview';

/* ---------- enrollment (no owner key yet) ---------- */
const A1 = new SoftAuth(-7); // ES256, with a counter
const noKeys = await openApprove(newReq(1));
check('preview on but no passkey enrolled: no passkey button', noKeys.nonce === null && !/<script/.test(noKeys.html));
const en1 = await enroll(A1, 'laptop');
check('enrollment page: GET renders the create button with a strict CSP that allows only its own nonce script', en1.pageStatus === 200 && /Create passkey/.test(en1.page) && /script-src 'nonce-[A-Za-z0-9_-]+'/.test(en1.csp) && /default-src 'none'/.test(en1.csp) && /data-rpid="localhost"/.test(en1.page));
check('enrollment: the POST verifies the registration and shows a 50-bit code (XXXXX-XXXXX)', en1.status === 200 && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(en1.code || ''), String(en1.status));
check('enrollment: nothing can approve before the code is typed back in the terminal', passkeys.activeCredentials().length === 0);
const reused = await fetch(`${H}/passkey/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: D }, body: new URLSearchParams({ t: en1.token, att: 'AA', cdj: 'AA' }).toString() });
check('enrollment: the link works once (a second POST is refused, 409)', reused.status === 409);
const reg1 = await passkeys.awaitRegistration(en1.token, { pollMs: 10 });
let wrongCode = '';
try { passkeys.confirmEnrollment(en1.token, { code: 'AAAA-AAAA' }); } catch (e) { wrongCode = e.message; }
check('enrollment: a wrong code enrolls nothing', /code does not match/.test(wrongCode) && passkeys.activeCredentials().length === 0);
// someone with file access swaps the public key in the pending file: the code no longer matches
const pend = JSON.parse(fs.readFileSync(passkeys.enrollFile, 'utf8'));
fs.writeFileSync(passkeys.enrollFile, JSON.stringify({ ...pend, registered: { ...pend.registered, publicKey: new SoftAuth(-7).cose && crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64') } }));
let swapped = '';
try { passkeys.confirmEnrollment(en1.token, { code: en1.code }); } catch (e) { swapped = e.message; }
check('enrollment: a public key swapped in the pending file changes the code, so the owner\'s code enrolls nothing', /code does not match/.test(swapped));
fs.writeFileSync(passkeys.enrollFile, JSON.stringify(pend));
const e1 = passkeys.confirmEnrollment(en1.token, { code: en1.code.toLowerCase().replace('-', ' ') });
check('enrollment: the right code (case and separator free) enrolls the passkey; reg matches', e1.cred === passkeys.credHash(A1.credId) && reg1.credId === b64u(A1.credId) && passkeys.activeCredentials().length === 1);
const enrolledEntry = ledger().find((x) => x.kind === 'passkey_enrolled');
check('ledger: passkey_enrolled records the credential id hash, a key hash, alg and label, never the credential id or the key', enrolledEntry?.cred === e1.cred && /^[0-9a-f]{32}$/.test(enrolledEntry.keyHash) && enrolledEntry.alg === -7 && enrolledEntry.label === 'laptop' && !JSON.stringify(ledger()).includes(b64u(A1.credId)) && !JSON.stringify(ledger()).includes(e1.publicKey));
check('enrollment: the pending file is removed', !fs.existsSync(passkeys.enrollFile));
check('ledger: passkey_enrolled written since 1.5.0 carries the format marker v: 2', enrolledEntry?.v === 2);
// enrollment negatives through the endpoint
const bad1 = await enroll(new SoftAuth(-7), 'x', { mutate: { origin: 'https://evil.example' } });
const bad2 = await enroll(new SoftAuth(-7), 'x', { mutate: { rpId: 'evil.example' } });
const bad3 = await enroll(new SoftAuth(-7), 'x', { mutate: { flags: 0x01 } });
const bad4 = await enroll(new SoftAuth(-7), 'x', { mutate: { challenge: b64u(crypto.randomBytes(32)) } });
const bad5 = await enroll(new SoftAuth(-7), 'x', { origin: 'https://evil.example' });
check('enrollment refused through the endpoint: wrong origin, wrong RP ID, no user verification, wrong challenge (400); cross-origin POST (403)', [bad1, bad2, bad3, bad4].every((b) => b.status === 400 && b.code === null) && bad5.status === 403, [bad1, bad2, bad3, bad4, bad5].map((b) => b.status).join(','));
let waitFailed = '';
const bad6 = await enroll(new SoftAuth(-7), 'x', { mutate: { flags: 0x01 } });
try { await passkeys.awaitRegistration(bad6.token, { pollMs: 10 }); } catch (e) { waitFailed = e.message; }
check('enrollment: a refused registration stops the waiting terminal at once (nothing enrolled)', /was refused/.test(waitFailed) && passkeys.activeCredentials().length === 1);
const late = passkeys.beginEnrollment({ label: 'late' });
check('enrollment: a link is refused after 10 minutes (410) and with a wrong token (403)', passkeys.enrollmentFor(late.token, Date.now() + 11 * 60_000).code === 410 && passkeys.enrollmentFor('B'.repeat(43)).code === 403);
fs.rmSync(passkeys.enrollFile, { force: true });
check('enrollment: an IP-address or plain-http non-local base URL cannot use passkeys', /IP address/.test(passkeys.passkeyRp('http://127.0.0.1:3334').error) && /plain http/.test(passkeys.passkeyRp('http://leeway.example:3334').error) && passkeys.passkeyRp('https://leeway.example').rpId === 'leeway.example');

// a pre-1.5.0 approval_decided (no nonce) in a ledger that holds no entry with a nonce yet: checked at use as before
{
  const rL = newReq(9), recL = getApprovalRecord(rL.id);
  const useBy = new Date(Date.now() + 10 * 60_000).toISOString(), exp = Date.now() + 4 * 60_000, n = b64u(crypto.randomBytes(18)), c = 'page-digest';
  const payload = decisionPayload(recL.id, recL.paramsHash, useBy);
  const a = A1.assert({ challenge: b64u(passkeys.approvalChallenge(payload, c, exp, n)), rpId: 'localhost', origin: D });
  const proof = { via: 'passkey', v: 1, cred: e1.cred, ad: a.ad, cdj: a.cdj, sig: a.sig, c, exp, n };
  policy.recordApprovalDecision({ approval: recL.id, paramsHash: recL.paramsHash, decision: 'approve', by: 'decision-link', useBy, passkey: { cred: e1.cred, signCount: A1.count, be: false, bs: false } });
  check('NEW-3: a pre-1.5.0 approval_decided without a nonce, before any entry that records one, verifies at use as before', !ledger().some((x) => x.passkey?.n) && passkeys.verifyPasskeyProof(payload, proof, { atUse: true }));
  // re-check NF-1: an entry in the pre-1.5.0 form (no assertion) never raises the floor of a passkey enrolled since 1.5.0,
  // even before the ledger holds an entry that records an assertion
  policy.recordApprovalDecision({ approval: 'LEGACY-FLOOR-0', paramsHash: 'x'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: e1.cred, signCount: 4294967295, be: false, bs: false } });
  const rN = newReq(7), gN = await openApprove(rN);
  const okN = direct(gN, rN, A1.assert({ challenge: gN.challenge, rpId: 'localhost', origin: D }));
  check('NF-1: an old-form counter does not lock out a passkey enrolled since 1.5.0 (no assertion recorded in the ledger yet)', !ledger().some((x) => x.passkey?.sig) && okN.ok === true, okN.error || '');
  // a passkey enrolled before 1.5.0 (its passkey_enrolled has no format marker): an older entry's counter still raises the
  // floor until the ledger holds an entry that records its assertion (as before 1.5.0)
  const L = new SoftAuth(-7), enL = await enroll(L, 'pre-1.5');
  const regL = JSON.parse(fs.readFileSync(passkeys.enrollFile, 'utf8'));
  fs.rmSync(passkeys.enrollFile, { force: true });
  const eL = { v: 1, cred: passkeys.credHash(L.credId), credId: regL.registered.credId, publicKey: regL.registered.publicKey, alg: -7, rpId: regL.rpId, origin: regL.origin, label: 'pre-1.5', uv: true, be: false, bs: false, signCount: regL.registered.signCount, aaguid: '', fmt: 'none', createdAt: new Date().toISOString() };
  const lf = path.join(dir, 'ledger.jsonl'), canon0 = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon0(v[k])}`).join(',')}}` : JSON.stringify(v));
  const raw0 = (fields) => { const last = ledger().at(-1), at = new Date().toISOString(); const x = { seq: last.seq + 1, at, day: at.slice(0, 10), ...fields, prev: last.hash }; x.hash = crypto.createHash('sha256').update(canon0(x)).digest('hex'); fs.appendFileSync(lf, `${JSON.stringify(x)}\n`); };
  raw0({ kind: 'passkey_enrolled', cred: eL.cred, keyHash: crypto.createHash('sha256').update(Buffer.from(eL.publicKey, 'base64')).digest('hex').slice(0, 32), alg: -7, label: 'pre-1.5', be: false, bs: false, signCount: eL.signCount });
  const sf = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  sf.credentials.push(eL);
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(sf));
  policy.recordApprovalDecision({ approval: 'LEGACY-FLOOR-1', paramsHash: 'x'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eL.cred, signCount: L.count + 5, be: false, bs: false } });
  const rF = newReq(8), gF = await openApprove(rF);
  const low = direct(gF, rF, L.assert({ challenge: gF.challenge, rpId: 'localhost', origin: D, count: L.count + 3 }));
  check('AH-1.5 F5: for a passkey enrolled before 1.5.0, before any entry records its assertion, an older entry\'s counter still raises the floor (as before 1.5.0)', enL.status === 200 && passkeys.activeCredentials().some((x) => x.cred === eL.cred) && !ledger().some((x) => x.passkey?.sig) && !low.ok && /counter went backwards/.test(low.error), low.error || '');
  const gF2 = await openApprove(rF);
  const highL = direct(gF2, rF, L.assert({ challenge: gF2.challenge, rpId: 'localhost', origin: D, count: L.count + 6 }));
  check('NF-1: ... and above it, it approves', highL.ok === true, highL.error || '');
  passkeys.revokePasskey(eL.cred, { reason: 'test cleanup' });
  A1.count += 10;
}

/* ---------- approving with a passkey (no owner key) ---------- */
const r2 = newReq(2);
const g2 = await openApprove(r2);
check('approve page: a passkey button with a challenge, the RP ID and the enrolled credential; CSP allows only its nonce script', g2.nonce && g2.challenge && g2.rpId === 'localhost' && g2.allow.length === 1 && g2.allow[0] === b64u(A1.credId) && /script-src 'nonce-/.test(g2.csp) && /Approve once with a passkey/.test(g2.html));
check('approve page: the passphrase or code path is still there as the alternative', /Confirm: approve once/.test(g2.html) && /Type this code/.test(g2.html));
const a2 = A1.assert({ challenge: g2.challenge, rpId: 'localhost', origin: D });
const p2 = await postPk(g2, a2);
check('a valid passkey assertion approves (200), decided_by decision-link', p2.status === 200 && /Approved/.test(p2.html) && getApproval(r2.id).status === 'approved' && getApproval(r2.id).decided_by === 'decision-link', String(p2.status));
const dec2 = ledger().filter((x) => x.kind === 'approval_decided' && x.approval === r2.id);
check('ledger: approval_decided carries the passkey credential id hash and its signature counter', dec2.length === 1 && dec2[0].passkey?.cred === e1.cred && dec2[0].passkey.signCount === A1.count && dec2[0].decision === 'approve');
check('the stored approval carries the assertion as its proof (via passkey); the agent view does not', getApprovalRecord(r2.id).proof?.via === 'passkey' && !('proof' in getApproval(r2.id)));
const replaySame = await postPk(g2, a2);
check('replayed assertion: the identical POST again is refused (already approved, challenge used)', replaySame.status === 409 && getApproval(r2.id).status === 'approved');
check('single use and exact parameters: other parameters are refused, the approved ones work once', /different|hash|parameters/i.test(consume(r2.id, params(99)) || '') && consume(r2.id, params(2)) === null && /already used/.test(consume(r2.id, params(2)) || ''));

// refusals: each leaves the request pending
const r3 = newReq(3), g3 = await openApprove(r3);
const wrongChallenge = await postPk(g3, A1.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D }));
check('refused: an assertion over another challenge (403)', wrongChallenge.status === 403 && /challenge does not match/.test(wrongChallenge.html) && getApproval(r3.id).status === 'pending');
const g3b = await openApprove(r3);
const wrongOrigin = await postPk(g3b, A1.assert({ challenge: g3b.challenge, rpId: 'localhost', origin: `http://localhost:${P + 1}` }));
check('refused: an assertion made on another origin (another port of localhost) (403)', wrongOrigin.status === 403 && /origin/.test(wrongOrigin.html) && getApproval(r3.id).status === 'pending');
const reuseNonce = await postPk(g3b, A1.assert({ challenge: g3b.challenge, rpId: 'localhost', origin: D }));
check('refused: a challenge is single use, even after a failed try (409, not counted as a wrong attempt)', reuseNonce.status === 409 && /unknown or was already used/.test(reuseNonce.html) && getApproval(r3.id).status === 'pending');
// an assertion made for request X, posted on request Y's page
const r4 = newReq(4), r5 = newReq(5);
const g4 = await openApprove(r4), g5 = await openApprove(r5);
const forX = A1.assert({ challenge: g4.challenge, rpId: 'localhost', origin: D });
const onY = await postPk(g5, forX);
check('refused: an assertion for another approval, posted with this approval\'s page (403)', onY.status === 403 && /challenge does not match/.test(onY.html) && getApproval(r5.id).status === 'pending' && getApproval(r4.id).status === 'pending');
const crossNonce = direct({ nonce: g4.nonce }, r5, A1.assert({ challenge: g4.challenge, rpId: 'localhost', origin: D }));
check('refused: another approval\'s challenge nonce', !crossNonce.ok && /another request/.test(crossNonce.error));
// replay of the successful assertion of r2 on a fresh page of r4: the nonce is new, the challenge is not
const g4b = await openApprove(r4);
const replayOther = await postPk(g4b, a2);
check('refused: a replayed assertion (r2\'s, accepted before) on another request\'s fresh page (403)', replayOther.status === 403 && getApproval(r4.id).status === 'pending');
// the rest through the same check, called directly (the wrong-attempt budget of the page is per process)
const g6 = await openApprove(r4);
const rp6 = direct(g6, r4, A1.assert({ challenge: g6.challenge, rpId: 'evil.example', origin: D }));
check('refused: wrong RP ID in the authenticator data', !rp6.ok && /RP ID/.test(rp6.error));
const g7 = await openApprove(r4);
const uv7 = direct(g7, r4, A1.assert({ challenge: g7.challenge, rpId: 'localhost', origin: D, flags: 0x01 }));
check('refused: no user verification (presence only)', !uv7.ok && /user verification/.test(uv7.error));
const g8 = await openApprove(r4);
const ty8 = direct(g8, r4, A1.assert({ challenge: g8.challenge, rpId: 'localhost', origin: D, type: 'webauthn.create' }));
check('refused: a registration-type client data', !ty8.ok && /type/.test(ty8.error));
const g9 = await openApprove(r4);
const cnt9 = direct(g9, r4, A1.assert({ challenge: g9.challenge, rpId: 'localhost', origin: D, count: dec2[0].passkey.signCount }));
const g9b = await openApprove(r4);
const cnt9b = direct(g9b, r4, A1.assert({ challenge: g9b.challenge, rpId: 'localhost', origin: D, count: 0 }));
check('refused: a counter that did not move forward (equal, or lower: replay or cloned authenticator)', !cnt9.ok && /counter went backwards/.test(cnt9.error) && !cnt9b.ok && /counter/.test(cnt9b.error));
const g10 = await openApprove(r4);
const exp10 = direct(g10, r4, A1.assert({ challenge: g10.challenge, rpId: 'localhost', origin: D }), Date.now() + 6 * 60_000);
check('refused: an expired challenge (5 minutes)', !exp10.ok && /expired/.test(exp10.error));
const g11 = await openApprove(r4);
const other = new SoftAuth(-7);
const unk11 = direct(g11, r4, other.assert({ challenge: g11.challenge, rpId: 'localhost', origin: D }));
check('refused: a credential that is not enrolled', !unk11.ok && /not enrolled/.test(unk11.error));
const g12 = await openApprove(r4);
const sig12 = direct(g12, r4, A1.assert({ challenge: g12.challenge, rpId: 'localhost', origin: D, signWith: other.priv }));
check('refused: a signature by another key over the right data', !sig12.ok && /signature does not verify/.test(sig12.error));
const g13 = await openApprove(r4);
const mal13 = direct(g13, r4, { id: 'not base64!', ad: 'AA', cdj: 'AA', sig: 'AA' });
check('refused: a malformed response', !mal13.ok && /malformed/.test(mal13.error));
// the request changed under the page (summary edited): the stored text no longer matches what the page showed
const g14 = await openApprove(r4);
editStore(r4.id, (a) => { a.summary = 'Pay 8 USDC to shop.example (edited)'; });
const ch14 = direct(g14, r4, A1.assert({ challenge: g14.challenge, rpId: 'localhost', origin: D }));
check('refused: the request text changed after the page was opened', !ch14.ok && /changed/.test(ch14.error));
check('after every refusal the request is still pending', getApproval(r4.id).status === 'pending' && getApproval(r3.id).status === 'pending' && getApproval(r5.id).status === 'pending');
// an expired approval: the decision is refused even with a valid passkey signer for it
const r15 = newReq(15), g15 = await openApprove(r15);
const ok15 = direct(g15, r15, A1.assert({ challenge: g15.challenge, rpId: 'localhost', origin: D }));
editStore(r15.id, (a) => { a.expiresAt = new Date(Date.now() - 1000).toISOString(); });
let exp15 = '';
try { decide(r15.id, 'approve', 'decision-link', { signer: ok15.signer }); } catch (e) { exp15 = e.message; }
check('refused: an expired approval, even with a valid passkey assertion for it', ok15.ok && /already expired/.test(exp15) && getApproval(r15.id).status === 'expired');
let use15 = '';
const r16 = newReq(16), g16 = await openApprove(r16);
const ok16 = direct(g16, r16, A1.assert({ challenge: g16.challenge, rpId: 'localhost', origin: D }));
try { decide(r16.id, 'approve', 'decision-link', { signer: { ...ok16.signer, useBy: new Date(Date.now() + 120 * 60_000).toISOString() } }); } catch (e) { use15 = e.message; }
check('refused: a use-by time other than the one the passkey signed (or outside the use window)', /use window|does not cover/.test(use15) && getApproval(r16.id).status === 'pending');
let other17 = '';
try { decide(r5.id, 'approve', 'decision-link', { signer: ok16.signer }); } catch (e) { other17 = e.message; }
check('refused under the lock: a passkey signer for one approval given to decide() for another', /does not cover/.test(other17) && getApproval(r5.id).status === 'pending');

// a passkey with no counter (synced passkeys report 0): accepted, replay is stopped by the single-use challenge instead
const A0 = new SoftAuth(-8, { counter: false });
const en0 = await enroll(A0, 'synced');
passkeys.confirmEnrollment(en0.token, { code: en0.code });
const r18 = newReq(18), g18 = await openApprove(r18);
const p18 = await postPk(g18, A0.assert({ challenge: g18.challenge, rpId: 'localhost', origin: D }));
const r19 = newReq(19), g19 = await openApprove(r19);
const p19 = await postPk(g19, A0.assert({ challenge: g19.challenge, rpId: 'localhost', origin: D }));
check('EdDSA passkey without a counter (always 0): approves, twice in a row (counter rule skipped when both are 0)', p18.status === 200 && p19.status === 200 && g18.allow.length === 2);
// without an owner key a revocation is unsigned (nothing to sign with) and counts, as before 1.5.0
const rvNoKey = passkeys.revokePasskey('synced');
const rvNoKeyEntry = ledger().filter((x) => x.kind === 'passkey_revoked' && x.cred === rvNoKey.cred).at(-1);
check('N-1: no owner key: a revocation is an unsigned ledger entry (with the label) and counts', rvNoKey.signed === false && rvNoKeyEntry && !('proof' in rvNoKeyEntry) && !('anchor' in rvNoKeyEntry) && rvNoKeyEntry.label === 'synced' && passkeys.activeCredentials().length === 1 && passkeys.passkeyRevocations().some((x) => x.cred === rvNoKey.cred && x.status === 'unsigned' && x.counts && x.note === null));

// team mode: a link only denies, with or without a passkey
process.env.LEEWAY_QUORUM = '2';
const r20 = newReq(20);
const l20 = decisions.decisionLinks(r20.id);
const tLink = `${D}/decide?t=${decisions.mintToken(getApprovalRecord(r20.id), 'approve')}`;
const gT = await fetch(go(tLink)); const gTh = await gT.text();
const tPage = { t: tok(tLink), cookie: (gT.headers.get('set-cookie') || '').split(';')[0], csrf: /name="csrf" value="([^"]+)"/.exec(gTh)?.[1], nonce: 'x' };
const tPost = await postPk(tPage, A1.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D }));
check('team mode: no approve link, no passkey button on a hand-minted approve link, and its POST is refused', l20.approve === null && !/pk_nonce/.test(gTh) && /can only deny/.test(gTh) && tPost.status === 403 && getApproval(r20.id).status === 'pending');
delete process.env.LEEWAY_QUORUM;

/* ---------- with an owner key ---------- */
const PASS = 'correct horse battery staple';
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);
check('owner key on: passkeys enrolled without it (unsigned) can no longer approve', passkeys.activeCredentials().length === 0 && passkeys.listPasskeys().every((k) => /not signed with the owner key/.test(k.problem)));
const rU = newReq(21), gU = await openApprove(rU);
check('owner key on, only unsigned passkeys: no passkey button', gU.nonce === null);
let noSigner = '';
const A2 = new SoftAuth(-8);
const en2 = await enroll(A2, 'phone');
try { passkeys.confirmEnrollment(en2.token, { code: en2.code }); } catch (e) { noSigner = e.message; }
check('owner key on: enrolling without the owner passphrase (signer) is refused', /owner passphrase/.test(noSigner));
const e2 = passkeys.confirmEnrollment(en2.token, { code: en2.code, signer });
check('owner key on: the enrolled passkey is signed with the owner key and can approve', e2.proof?.via === 'owner' && passkeys.activeCredentials().length === 1);
// an unsigned passkey assertion (A1) is refused
const r22 = newReq(22), g22 = await openApprove(r22);
const unsigned22 = await postPk(g22, A1.assert({ challenge: g22.challenge, rpId: 'localhost', origin: D }));
check('owner key on: an assertion from an unsigned passkey is refused (403)', unsigned22.status === 403 && /not signed with the owner key/.test(unsigned22.html) && getApproval(r22.id).status === 'pending');
// hand-added passkey: an entry written into passkeys.json without the owner signature or the ledger
const store = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
const evil = new SoftAuth(-7);
const evilSpki = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(evil.cose.get(-2)), y: b64u(evil.cose.get(-3)) }, format: 'jwk' }).export({ format: 'der', type: 'spki' }).toString('base64');
store.credentials.push({ ...e2, cred: passkeys.credHash(evil.credId), credId: b64u(evil.credId), publicKey: evilSpki, alg: -7 });
fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(store));
check('a passkey added to passkeys.json by hand (owner signature copied from another entry, no ledger entry) cannot approve', passkeys.activeCredentials().length === 1 && /not recorded in the ledger|not signed/.test(passkeys.listPasskeys().find((k) => k.cred === passkeys.credHash(evil.credId))?.problem || ''));
// the owner key file is not on this server (only the public key, the Docker layout): a passkey still approves
const keyPath = process.env.LEEWAY_OWNER_KEY_FILE;
const g23 = await (async () => { fs.renameSync(keyPath, `${keyPath}.away`); try { return await openApprove(newReq(23)); } finally { /* restored below */ } })();
const r23 = getApprovalRecord(JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.at(-1).id);
const p23 = await postPk(g23, A2.assert({ challenge: g23.challenge, rpId: 'localhost', origin: D }));
fs.renameSync(`${keyPath}.away`, keyPath);
check('owner key on, key file not on this server: the page offers the passkey and the passkey approves', /owner key file is not on this server/.test(g23.html) && g23.nonce && p23.status === 200 && getApproval(r23.id).status === 'approved', String(p23.status));
check('owner key on: a passkey approval is verified again when it is used, and works once', consume(r23.id, params(23)) === null && /already used/.test(consume(r23.id, params(23)) || ''));
// approved and not used yet: then approvals.json is edited
const r24 = newReq(24), g24 = await openApprove(r24);
const p24 = await postPk(g24, A2.assert({ challenge: g24.challenge, rpId: 'localhost', origin: D }));
const r25 = newReq(25);
editStore(r25.id, (a, db) => { const src = db.items.find((x) => x.id === r24.id); Object.assign(a, { status: 'approved', useBy: src.useBy, proof: src.proof, decidedBy: 'decision-link', decidedAt: src.decidedAt }); });
check('owner key on: r24\'s passkey proof copied onto another request does not make it usable', p24.status === 200 && /no valid owner signature/.test(consume(r25.id, params(25)) || ''));
const useBy24 = getApprovalRecord(r24.id).useBy;
editStore(r24.id, (a) => { a.useBy = new Date(Date.parse(a.useBy) + 30 * 60_000).toISOString(); });
check('owner key on: extending the use-by time in approvals.json voids the passkey proof', /no valid owner signature/.test(consume(r24.id, params(24)) || ''));
editStore(r24.id, (a) => { a.useBy = useBy24; });
process.env.LEEWAY_PASSKEY = '';
const offUse = consume(r24.id, params(24));
process.env.LEEWAY_PASSKEY = 'preview';
check('owner key on: with the preview turned off, a passkey-approved request is not usable (fail closed)', /no valid owner signature/.test(offUse || ''));
// preview off: POST with passkey fields is the plain passphrase path (no passphrase: refused)
const r26 = newReq(26), g26 = await openApprove(r26);
process.env.LEEWAY_PASSKEY = '';
const off26 = await postPk(g26, A2.assert({ challenge: g26.challenge, rpId: 'localhost', origin: D }));
process.env.LEEWAY_PASSKEY = 'preview';
check('preview off: passkey fields in the POST are ignored (the passphrase is still required, nothing decided)', off26.status === 403 && /passphrase/i.test(off26.html) && getApproval(r26.id).status === 'pending');
// revocation: an approved, unused request signed with the revoked passkey is void; the passkey approves nothing more
const r27 = newReq(27), g27 = await openApprove(r27);
const p27 = await postPk(g27, A2.assert({ challenge: g27.challenge, rpId: 'localhost', origin: D }));
const r28 = newReq(28), g28 = await openApprove(r28);
let noPass = '';
try { passkeys.revokePasskey(e2.cred.slice(0, 8)); } catch (e) { noPass = e.message; }
check('N-1: owner key on: revoking without the owner passphrase (signer) is refused, nothing recorded', /needs the owner passphrase/.test(noPass) && !ledger().some((x) => x.kind === 'passkey_revoked' && x.cred === e2.cred));
const rv = passkeys.revokePasskey(e2.cred.slice(0, 8), { signer });
const revokedUse = consume(r27.id, params(27));
const p28 = await postPk(g28, A2.assert({ challenge: g28.challenge, rpId: 'localhost', origin: D }));
check('revoked: recorded in the ledger (passkey_revoked) and removed from passkeys.json', rv.cred === e2.cred && ledger().some((x) => x.kind === 'passkey_revoked' && x.cred === e2.cred) && !passkeys.listPasskeys().some((k) => k.cred === e2.cred));
check('revoked: an approved, unused request it signed is void (owner key on)', p27.status === 200 && /no valid owner signature/.test(revokedUse || ''));
check('revoked: its assertion is refused (403), the request stays pending', p28.status === 403 && /revoked/.test(p28.html) && getApproval(r28.id).status === 'pending');
// restoring an older passkeys.json does not bring it back
const st2 = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
st2.credentials.push(e2);
fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st2));
check('revoked: putting it back into passkeys.json does not revive it (the ledger entry stands)', /revoked/.test(passkeys.listPasskeys().find((k) => k.cred === e2.cred)?.problem || '') && !passkeys.activeCredentials().some((k) => k.cred === e2.cred));
let reEnroll = '';
try { passkeys.revokePasskey(e2.cred, { signer }); } catch (e) { reEnroll = e.message; }
check('revoked: revoking twice is refused', /already revoked/.test(reEnroll));

/* ---------- doctor and the ledger ---------- */
const A3 = new SoftAuth(-7);
const en3 = await enroll(A3, 'key');
passkeys.confirmEnrollment(en3.token, { code: en3.code, signer });
const doc = []; await doctor({ env: process.env, out: (l) => doc.push(l) });
const docText = doc.join('\n');
check('doctor: a passkeys (preview) row with the usable count, the origin and RP ID, and the red team note', /passkeys \(preview\)/.test(docText) && /1 passkey\(s\) can approve on http:\/\/localhost/.test(docText) && /RP ID localhost/.test(docText) && /re-check pending/.test(docText));
check('doctor: a row for each passkey that cannot approve (unsigned, revoked, hand-added)', (docText.match(/cannot approve:/g) || []).length >= 3);
const doc2 = []; await doctor({ env: { ...process.env, LEEWAY_DECISION_BASE_URL: 'http://127.0.0.1:3334' }, out: (l) => doc2.push(l) });
check('doctor: an IP-address base URL is flagged (browsers refuse passkeys there)', /passkeys \(preview\).*IP address/.test(doc2.join('\n')));
const v = policy.verifyLedger();
check('the ledger still verifies after every enrollment, approval and revocation', v.ok, v.error || '');

/* ---------- red team AH regressions ---------- */
const refusedWith = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
// AH-1: the enrollment code is an HMAC keyed by the one-time token; the pending file never holds the token
{
  const owner1 = new SoftAuth(-7), attacker = new SoftAuth(-7);
  const { url, token } = passkeys.beginEnrollment({ label: 'ah1' });
  const html = await (await fetch(go(url))).text();
  const challenge = /data-challenge="([^"]+)"/.exec(html)[1];
  const reg = owner1.register({ challenge, rpId: 'localhost', origin: D });
  const post = await fetch(`${H}/passkey/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: D }, body: new URLSearchParams({ t: token, att: reg.att, cdj: reg.cdj }).toString() });
  const shown = /class="code">([A-Z0-9-]+)</.exec(await post.text())?.[1];
  const raw = fs.readFileSync(passkeys.enrollFile, 'utf8');
  const pend1 = JSON.parse(raw);
  check('AH-1: the pending enrollment file holds the token hash, never the token', !raw.includes(token) && /^[0-9a-f]{64}$/.test(pend1.tokenHash));
  const r = pend1.registered;
  const fields = { credId: r.credId, publicKey: r.publicKey, alg: r.alg, challenge: pend1.challenge, signCount: r.signCount, be: r.be, bs: r.bs };
  check('AH-1: the code depends on the token (another token gives another code for the same registration)', passkeys.enrollCode(token, fields) === shown && passkeys.enrollCode('B'.repeat(43), fields) !== shown);
  // a same-user process swaps its own credential into the registered pending enrollment (it cannot compute the code)
  const atkSpki = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(attacker.cose.get(-2)), y: b64u(attacker.cose.get(-3)) }, format: 'jwk' }).export({ format: 'der', type: 'spki' }).toString('base64');
  fs.writeFileSync(passkeys.enrollFile, JSON.stringify({ ...pend1, registered: { ...r, credId: b64u(attacker.credId), publicKey: atkSpki, alg: -7 } }));
  let sub = '';
  try { passkeys.confirmEnrollment(token, { code: shown, signer }); } catch (e) { sub = e.message; }
  check('AH-1: a credential substituted in the pending file is refused with the code the owner saw (nothing enrolled)', /code does not match/.test(sub) && !passkeys.listPasskeys().some((k) => k.cred === passkeys.credHash(attacker.credId)));
  fs.writeFileSync(passkeys.enrollFile, JSON.stringify({ ...pend1, registered: { ...r, signCount: 999999 } }));
  let cnt = '';
  try { passkeys.confirmEnrollment(token, { code: shown, signer }); } catch (e) { cnt = e.message; }
  check('AH-1: the code also covers the registration counter and flags (an edited counter is refused)', /code does not match/.test(cnt));
  fs.rmSync(passkeys.enrollFile, { force: true });
}
// AH-2: small-order Ed25519 keys are refused at registration and as stored keys
{
  const ID = Buffer.alloc(32); ID[0] = 1;
  const small = new SoftAuth(-8);
  const ch = crypto.randomBytes(32);
  const rr = small.register({ challenge: b64u(ch), rpId: 'localhost', origin: D, cose: new Map([[1, 1], [3, -8], [-1, 6], [-2, ID]]) });
  check('AH-2: registration with the neutral-element Ed25519 key is refused', refusedWith(() => webauthn.verifyRegistration({ attestationObject: Buffer.from(rr.att, 'base64url'), clientDataJSON: Buffer.from(rr.cdj, 'base64url'), challenge: ch, rpId: 'localhost', origin: D }), /small-order/));
  const spki = (x) => Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), x]).toString('base64');
  const order8 = Buffer.from('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'hex');
  const nonCanon = Buffer.from('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'hex');
  check('AH-2: stored small-order or non-canonical Ed25519 keys are refused (neutral, order 8, p+1)', [ID, order8, nonCanon].every((x) => refusedWith(() => webauthn.spkiToKey(spki(x), -8), /small-order|canonical|ed25519|key/i)));
  const forged = Buffer.concat([ID, Buffer.alloc(32)]);
  const ad = Buffer.concat([sha256(Buffer.from('localhost')), Buffer.from([5]), Buffer.alloc(4)]);
  const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: b64u(ch), origin: D }));
  check('AH-2: the fixed forged signature (R = identity, S = 0) is refused', refusedWith(() => webauthn.verifyAssertion({ authenticatorData: ad, clientDataJSON: cdj, signature: forged, challenge: ch, rpId: 'localhost', origin: D, publicKey: spki(ID), alg: -8, storedSignCount: 0 }), /small-order/));
  let good = 0;
  for (let i = 0; i < 200; i++) if (!webauthn.ed25519KeyProblem(Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url'))) good++;
  check('AH-2: 200 random Ed25519 keys are all accepted', good === 200);
}
// AH-5: CBOR integers and lengths in their shortest form only; text must be valid UTF-8
check('AH-5: non-minimal CBOR integers and lengths are refused (24 as 0x18 0x01, a 2-byte 0x0001, a 1-byte length 0x05)', [[0x18, 0x01], [0x19, 0x00, 0x01], [0x58, 0x05, 1, 2, 3, 4, 5]].every((b) => refusedWith(() => webauthn.cborDecode(Buffer.from(b)), /shortest/)) && webauthn.cborDecode(Buffer.from([0x18, 0x18]))[0] === 24);
check('AH-5: CBOR text that is not valid UTF-8 is refused', refusedWith(() => webauthn.cborDecode(Buffer.from([0x62, 0xc3, 0x28])), /UTF-8/) && webauthn.cborDecode(Buffer.from([0x62, 0xc3, 0xa9]))[0] === 'é');
{
  const a = new SoftAuth(-7);
  const ch = crypto.randomBytes(32);
  const wideCose = Buffer.concat([Buffer.from([0xa5, 0x18, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), cbor(a.cose.get(-2)), Buffer.from([0x22]), cbor(a.cose.get(-3))]);
  const ad = Buffer.concat([sha256(Buffer.from('localhost')), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 32]), a.credId, wideCose]);
  const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', ad]]));
  const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: b64u(ch), origin: D }));
  check('AH-5: a COSE key with a non-minimal integer is refused at registration', refusedWith(() => webauthn.verifyRegistration({ attestationObject: att, clientDataJSON: cdj, challenge: ch, rpId: 'localhost', origin: D }), /shortest/));
}
// AH-4: the registration counter is the floor; N-2: backup eligibility must match, a backup-state change is shown
const A4 = new SoftAuth(-7);
A4.count = 1000;
const en4 = await enroll(A4, 'counter', { mutate: { count: 1000, flags: 0x0d } }); // UP | UV | BE, counter 1000
const e4 = passkeys.confirmEnrollment(en4.token, { code: en4.code, signer });
check('AH-4: the registration counter is stored (passkeys.json and passkey_enrolled)', e4.signCount === 1000 && ledger().find((x) => x.kind === 'passkey_enrolled' && x.cred === e4.cred)?.signCount === 1000);
const r40 = newReq(40);
const g40 = await openApprove(r40);
const low = direct(g40, r40, A4.assert({ challenge: g40.challenge, rpId: 'localhost', origin: D, count: 5, flags: 0x0d }));
check('AH-4: a first assertion with a counter below the registration\'s is refused', !low.ok && /counter went backwards \(5 after 1000\)/.test(low.error));
const g41 = await openApprove(r40);
const noBe = direct(g41, r40, A4.assert({ challenge: g41.challenge, rpId: 'localhost', origin: D, count: 1001, flags: 0x05 }));
check('N-2: an assertion whose backup eligibility differs from enrollment is refused', !noBe.ok && /backup eligibility changed/.test(noBe.error));
const g42 = await openApprove(r40);
const p42 = await postPk(g42, A4.assert({ challenge: g42.challenge, rpId: 'localhost', origin: D, count: 1002, flags: 0x1d })); // now backed up
check('AH-4 / N-2: a counter above the registration\'s approves; a backup-state change alone does not refuse', p42.status === 200 && getApproval(r40.id).status === 'approved', String(p42.status));
check('N-2: passkey list shows the backup state changed since enrollment', /now backed up/.test(passkeys.listPasskeys().find((k) => k.cred === e4.cred)?.flagsChanged || ''));
const docN2 = []; await doctor({ env: process.env, out: (l) => docN2.push(l) });
check('N-2: doctor shows the backup-state change for that passkey', new RegExp(`${e4.cred.slice(0, 12)}.*now backed up`).test(docN2.join('\n')));
// AH-3: the challenge is bound to the page session, and a POST refused before the passkey check uses it up
{
  const r43 = newReq(43);
  const gA = await openApprove(r43);
  const asr = A4.assert({ challenge: gA.challenge, rpId: 'localhost', origin: D, count: 1003, flags: 0x1d });
  const noCookie = await postPk({ ...gA, cookie: '' }, asr);
  const again = await postPk(gA, asr);
  check('AH-3: a POST that fails the CSRF check still uses up the passkey challenge (the same assertion then fails)', noCookie.status === 403 && again.status === 409 && /unknown or was already used/.test(again.html) && getApproval(r43.id).status === 'pending');
  const gO = await openApprove(r43), gB = await openApprove(r43);
  const asr2 = A4.assert({ challenge: gO.challenge, rpId: 'localhost', origin: D, count: 1004, flags: 0x1d });
  const cross = await postPk({ ...gB, nonce: gO.nonce }, asr2);
  check('AH-3: the owner\'s assertion posted from another page session (its own cookie and CSRF, the owner\'s nonce) is refused', cross.status === 409 && /another page/.test(cross.html) && getApproval(r43.id).status === 'pending');
}
// AH-6: no challenge for HEAD, a per-request cap, no cross-request eviction, stale challenges are not wrong attempts
{
  const rX = newReq(44), rY = newReq(45);
  const lX = decisions.decisionLinks(rX.id).approve;
  const before = passkeys.openChallenges(rX.id);
  for (let i = 0; i < 30; i++) await fetch(go(lX), { method: 'HEAD' });
  check('AH-6: HEAD requests mint no challenge', passkeys.openChallenges(rX.id) === before);
  const gY = await openApprove(rY);
  for (let i = 0; i < 40; i++) await fetch(go(lX));
  check('AH-6: page loads of one request keep at most 8 of its challenges', passkeys.openChallenges(rX.id) <= 8, String(passkeys.openChallenges(rX.id)));
  const y = direct(gY, rY, A4.assert({ challenge: gY.challenge, rpId: 'localhost', origin: D, count: 1005, flags: 0x1d }));
  check('AH-6: another request\'s page loads do not push out the owner\'s open challenge', y.ok, y.error || '');
  const rZ = newReq(46);
  const bogus = [];
  for (let i = 0; i < 12; i++) { const gZ = await openApprove(rZ); bogus.push((await postPk({ ...gZ, nonce: b64u(crypto.randomBytes(18)) }, A4.assert({ challenge: gZ.challenge, rpId: 'localhost', origin: D, count: 1006 + i, flags: 0x1d }))).status); }
  const gZ = await openApprove(rZ);
  const pZ = await postPk(gZ, A4.assert({ challenge: gZ.challenge, rpId: 'localhost', origin: D, count: 2000, flags: 0x1d }));
  check('AH-6: 12 unknown challenges are not wrong attempts (no per-request or global lock): the owner still approves', bogus.every((s) => s === 409) && pZ.status === 200 && getApproval(rZ.id).status === 'approved', `${bogus.join(',')} then ${pZ.status}`);
}
const vEnd = policy.verifyLedger();
check('the ledger still verifies after the red team AH regressions', vEnd.ok, vEnd.error || '');

/* ---------- red team N-1: owner-signed revocations ---------- */
// writes a hash-chained line by hand, as a same-user process with file access can (red team N-1: L2 / L3)
const ledgerFile = path.join(dir, 'ledger.jsonl');
const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
const appendRaw = (fields) => {
  const last = ledger().at(-1);
  const at = fields.at ?? new Date().toISOString();
  const e = { seq: last.seq + 1, at, day: at.slice(0, 10), ...fields, prev: last.hash };
  e.hash = crypto.createHash('sha256').update(canon(e)).digest('hex');
  fs.appendFileSync(ledgerFile, `${JSON.stringify(e)}\n`);
  return e;
};
const revOf = (cred) => (passkeys.passkeyRevocations() ?? []).filter((x) => x.cred === cred);
{
  const ent = ledger().filter((x) => x.kind === 'passkey_revoked' && x.cred === e2.cred);
  const sigOk = ent.length === 1 && crypto.verify(null, Buffer.from(canon(passkeys.revokePayload(ent[0]))), crypto.createPublicKey({ key: Buffer.from(owner.ownerPublicKeyB64(), 'base64'), format: 'der', type: 'spki' }), Buffer.from(ent[0].proof?.sig ?? '', 'base64'));
  const prevEntry = ledger().find((x) => x.seq === ent[0].seq - 1);
  check('N-1: the revocation entry carries the owner signature over cred, label, time and its ledger anchor (the entry before it)', rv.signed && ent[0].proof?.via === 'owner' && sigOk && ent[0].label === 'phone' && ent[0].anchor?.seq === ent[0].seq - 1 && ent[0].anchor?.hash === ent[0].prev && prevEntry?.hash === ent[0].anchor.hash);
  const st = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  check('N-1: a copy of the signed revocation is kept in passkeys.json', st.revocations?.length === 1 && st.revocations[0].cred === e2.cred && st.revocations[0].proof?.sig === ent[0].proof.sig);
  const recs = revOf(e2.cred);
  check('N-1: passkey list / doctor data: owner-signed, anchored, in the ledger, nothing to report', recs.length === 2 && recs.every((x) => x.status === 'signed' && x.counts && x.note === null) && recs.find((x) => x.source === 'ledger')?.anchored === true && recs.find((x) => x.source === 'store')?.inLedger === true);
  // a ledger rewritten to drop the entry: the signed copy in passkeys.json still counts and is reported
  const noLedger = passkeys.revocationState({ revocations: [] }, st);
  check('N-1: a signed copy in passkeys.json counts when the ledger has no entry (rewritten), and says so', noLedger.records.some((x) => x.cred === e2.cred && x.source === 'store' && x.status === 'signed' && x.counts && x.inLedger === false));
  const tampered = passkeys.revocationState({ revocations: [] }, { ...st, revocations: [{ ...st.revocations[0], cred: e1.cred }] });
  check('N-1: a signed copy in passkeys.json moved onto another credential counts for nothing', tampered.records.every((x) => !(x.cred === e1.cred && x.counts)));
}
// a fresh owner-signed passkey the following entries target
const A5 = new SoftAuth(-7);
const en5 = await enroll(A5, 'tablet');
const e5 = passkeys.confirmEnrollment(en5.token, { code: en5.code, signer });
const active5 = () => passkeys.activeCredentials().some((k) => k.cred === e5.cred);
check('N-1 setup: a new owner-signed passkey can approve', active5());
{
  // forged: a revocation entry with a signature by another key over the right payload
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  policy.recordPasskeyEvent('passkey_revoked', { cred: e5.cred, label: 'tablet', sign: (b) => ({ via: 'owner', sig: crypto.sign(null, Buffer.from(canon(passkeys.revokePayload(b))), other).toString('base64') }) });
  // unsigned-looking but carrying a garbage proof
  appendRaw({ kind: 'passkey_revoked', cred: e5.cred, label: 'tablet', proof: { via: 'owner', sig: 'AAAA' } });
  const recs = revOf(e5.cred);
  check('N-1: a forged revocation (signed by another key, or a garbage signature) revokes nothing', active5() && recs.length === 2 && recs.every((x) => x.status === 'invalid' && !x.counts && /does not verify: ignored/.test(x.note)));
  // a genuine owner-signed revocation (e2's), moved onto e5: its payload names e2, so it does not verify for e5
  const g = ledger().find((x) => x.kind === 'passkey_revoked' && x.cred === e2.cred && x.proof);
  appendRaw({ kind: 'passkey_revoked', cred: e5.cred, label: g.label, anchor: g.anchor, proof: g.proof, at: g.at });
  check('N-1: a genuine signed revocation of another passkey, moved onto this one, revokes nothing', active5() && revOf(e5.cred).every((x) => !x.counts));
  // replayed: e2's signed revocation appended again elsewhere: still e2 only, flagged as not anchored where it sits
  appendRaw({ kind: 'passkey_revoked', cred: g.cred, label: g.label, anchor: g.anchor, proof: g.proof, at: g.at });
  const rep = revOf(e2.cred).filter((x) => x.source === 'ledger');
  check('N-1: a replayed signed revocation still names only its own passkey and is flagged as not anchored there', active5() && rep.length === 2 && rep.every((x) => x.status === 'signed' && x.counts) && rep.filter((x) => x.anchored === false && /rewritten around it, or it was copied/.test(x.note)).length === 1);
  const docF = []; await doctor({ env: process.env, out: (l) => docF.push(l) });
  const docFText = docF.join('\n');
  check('N-1: doctor shows the forged and the replayed revocation (passkey revocation rows), and counts the signed one', /passkey revocation.*does not verify: ignored/.test(docFText) && /passkey revocation.*copied from another ledger/.test(docFText) && /revoked with an owner signature/.test(docFText));
  // a forged entry does not stop the owner from revoking it for real
  const rv5 = passkeys.revokePasskey(e5.cred, { signer });
  check('N-1: the owner can still revoke a passkey that only forged entries "revoke"; then it is revoked (owner-signed)', rv5.signed && !active5() && revOf(e5.cred).some((x) => x.status === 'signed' && x.source === 'ledger' && x.anchored));
}
{
  // unsigned, with an owner key loaded: what preview builds before 1.5.0 wrote (and what a same-user process can write).
  // Honoured: revoking more is safe; shown as a warning; the owner can add a signed revocation on top
  const A6 = new SoftAuth(-8);
  const en6 = await enroll(A6, 'watch');
  const e6 = passkeys.confirmEnrollment(en6.token, { code: en6.code, signer });
  const before = passkeys.activeCredentials().some((k) => k.cred === e6.cred);
  policy.recordPasskeyEvent('passkey_revoked', { cred: e6.cred, reason: 'lost' });
  const recs = revOf(e6.cred);
  check('N-1: a legacy unsigned revocation (owner key on) still revokes, and is reported as unsigned', before && !passkeys.activeCredentials().some((k) => k.cred === e6.cred) && /revoked/.test(passkeys.listPasskeys().find((k) => k.cred === e6.cred)?.problem || '') && recs.length === 1 && recs[0].status === 'unsigned' && recs[0].counts && /unsigned ledger entry/.test(recs[0].note));
  const docU = []; await doctor({ env: process.env, out: (l) => docU.push(l) });
  check('N-1: doctor shows the unsigned revocation as a passkey revocation warning', new RegExp(`passkey revocation.*${e6.cred.slice(0, 12)}.*unsigned ledger entry`).test(docU.join('\n')));
  const rv6 = passkeys.revokePasskey(e6.cred, { signer });
  check('N-1: the owner can add a signed revocation on top of an unsigned one; a second signed one is refused', rv6.signed && revOf(e6.cred).some((x) => x.status === 'signed') && /already revoked/.test((() => { try { passkeys.revokePasskey(e6.cred, { signer }); return ''; } catch (e) { return e.message; } })()));
  check('N-1: the ledger still verifies with signed, forged, replayed and unsigned revocations in it', policy.verifyLedger().ok);
}

{
  // the emergency path: no passphrase at hand (`passkey revoke <id> --unsigned`), signed later (`--resign`)
  const A9 = new SoftAuth(-7);
  const en9 = await enroll(A9, 'spare');
  const e9 = passkeys.confirmEnrollment(en9.token, { code: en9.code, signer });
  const r90 = newReq(90), g90 = await openApprove(r90);
  const p90 = await postPk(g90, A9.assert({ challenge: g90.challenge, rpId: 'localhost', origin: D }));
  const r91 = newReq(91), g91 = await openApprove(r91);
  const msg = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
  check('emergency revoke: without a signer and without --unsigned it is refused and names --unsigned', /--unsigned/.test(msg(() => passkeys.revokePasskey(e9.cred.slice(0, 10)))));
  check('emergency revoke: --resign on a passkey that is not revoked is refused', /is not revoked/.test(msg(() => passkeys.revokePasskey(e9.cred.slice(0, 10), { signer, resign: true }))));
  const u9 = passkeys.revokePasskey(e9.cred.slice(0, 10), { unsigned: true, reason: 'phone lost' });
  const ent9 = ledger().filter((x) => x.kind === 'passkey_revoked' && x.cred === e9.cred);
  const use90 = consume(r90.id, params(90));
  const p91 = await postPk(g91, A9.assert({ challenge: g91.challenge, rpId: 'localhost', origin: D }));
  check('emergency revoke: --unsigned (owner key on) writes one unsigned entry, no copy in passkeys.json', !u9.signed && ent9.length === 1 && !('proof' in ent9[0]) && ent9[0].label === 'spare' && !(JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')).revocations ?? []).some((x) => x.cred === e9.cred));
  check('emergency revoke: it blocks use: an approved, unused request it signed is void and its assertion is refused', p90.status === 200 && /no valid owner signature/.test(use90 || '') && p91.status === 403 && /revoked/.test(p91.html) && getApproval(r91.id).status === 'pending');
  check('emergency revoke: a second --unsigned revoke adds nothing (refused)', /already revoked/.test(msg(() => passkeys.revokePasskey(e9.cred, { unsigned: true }))));
  const docE = []; await doctor({ env: process.env, out: (l) => docE.push(l) });
  const docEText = docE.join('\n');
  check('emergency revoke: doctor warns it is unsigned and how to sign it (--resign)', new RegExp(`passkey revocation.*${e9.cred.slice(0, 12)}.*unsigned ledger entry`).test(docEText) && new RegExp(`passkey revoke --resign ${e9.cred.slice(0, 12)}`).test(docEText));
  check('emergency revoke: --resign needs the owner passphrase (signer)', /needs the owner passphrase/.test(msg(() => passkeys.revokePasskey(e9.cred.slice(0, 10), { resign: true }))));
  const s9 = passkeys.revokePasskey(e9.cred.slice(0, 10), { signer, resign: true }); // by prefix, though it left passkeys.json
  const recs9 = revOf(e9.cred);
  check('emergency revoke: --resign adds the owner-signed record (ledger and passkeys.json), still revoked', s9.signed && s9.label === 'spare' && recs9.some((x) => x.source === 'ledger' && x.status === 'signed' && x.anchored) && recs9.some((x) => x.source === 'store' && x.status === 'signed') && !passkeys.activeCredentials().some((k) => k.cred === e9.cred) && /no valid owner signature/.test(consume(r90.id, params(90)) || ''));
  const docS = []; await doctor({ env: process.env, out: (l) => docS.push(l) });
  check('emergency revoke: after --resign the unsigned warning is gone (no note, no doctor row)', recs9.every((x) => x.note === null) && !new RegExp(`passkey revocation.*${e9.cred.slice(0, 12)}`).test(docS.join('\n')));
  check('emergency revoke: --resign twice is refused', /already revoked with an owner signature/.test(msg(() => passkeys.revokePasskey(e9.cred, { signer, resign: true }))));
}
/* ---------- red team NEW-3: stored-proof checks when the approval is used ---------- */
const USE_MS = 10 * 60_000;
// a passkey approval written by hand: approvals.json says approved with `proof`, the ledger holds `rec` (as a decide() that
// skipped its own checks would have written them)
const cdjHashOf = (cdj) => sha256(Buffer.from(cdj, 'base64url')).toString('hex');
function craftApproval(rec, auth, { count, n = b64u(crypto.randomBytes(18)), recordN = n, recordCount = count, decided = true, fields = true } = {}) {
  const useBy = new Date(Date.now() + USE_MS).toISOString();
  const exp = Date.now() + 4 * 60_000;
  const payload = decisionPayload(rec.id, getApprovalRecord(rec.id).paramsHash, useBy);
  const c = 'page-digest';
  const a = auth.assert({ challenge: b64u(passkeys.approvalChallenge(payload, c, exp, n)), rpId: 'localhost', origin: D, count });
  const proof = { via: 'passkey', v: 1, cred: passkeys.credHash(auth.credId), ad: a.ad, cdj: a.cdj, sig: a.sig, c, exp, n };
  if (decided) policy.recordApprovalDecision({ approval: rec.id, paramsHash: getApprovalRecord(rec.id).paramsHash, decision: 'approve', by: 'decision-link', useBy, passkey: { cred: proof.cred, signCount: recordCount, be: false, bs: false, ...(recordN != null && { n: recordN }), ...(fields && { ad: a.ad, sig: a.sig, cdjHash: cdjHashOf(a.cdj) }) } });
  editStore(rec.id, (x) => Object.assign(x, { status: 'approved', useBy, proof, decidedBy: 'decision-link', decidedAt: new Date().toISOString() }));
  return proof;
}
const A7 = new SoftAuth(-7); // keeps a counter
const en7 = await enroll(A7, 'yubikey');
const e7 = passkeys.confirmEnrollment(en7.token, { code: en7.code, signer });
const A8 = new SoftAuth(-8, { counter: false }); // always 0
const en8 = await enroll(A8, 'cloud');
const e8 = passkeys.confirmEnrollment(en8.token, { code: en8.code, signer });
{
  const r60 = newReq(60), g60 = await openApprove(r60);
  const p60 = await postPk(g60, A7.assert({ challenge: g60.challenge, rpId: 'localhost', origin: D }));
  const d60 = ledger().find((x) => x.kind === 'approval_decided' && x.approval === r60.id);
  check('NEW-3: approval_decided records the challenge nonce the server issued (passkey.n)', p60.status === 200 && d60?.passkey?.n === g60.nonce && d60.passkey.cred === e7.cred);
  check('NEW-3: a passkey approval with the recorded nonce is usable once', consume(r60.id, params(60)) === null);
  // the same assertion carrying another nonce: not the challenge the server issued for this request
  const r61 = newReq(61);
  craftApproval(r61, A8, { count: 0, n: b64u(crypto.randomBytes(18)), recordN: b64u(crypto.randomBytes(18)) });
  check('NEW-3: a stored proof whose challenge nonce differs from the one recorded in approval_decided is refused', /no valid owner signature/.test(consume(r61.id, params(61)) || ''));
  const r62 = newReq(62);
  craftApproval(r62, A8, { count: 0 });
  check('NEW-3 control: the same hand-written approval with the recorded nonce is usable', consume(r62.id, params(62)) === null);
  // an approval_decided without a nonce, after the ledger holds entries that record one (red team AH-1.5 F4): refused
  const r63 = newReq(63);
  craftApproval(r63, A8, { count: 0, recordN: null });
  check('AH-1.5 F4: an approval_decided without a nonce, recorded after entries that carry one, is refused at use', !('n' in (ledger().find((x) => x.kind === 'approval_decided' && x.approval === r63.id)?.passkey ?? { n: 1 })) && /no valid owner signature/.test(consume(r63.id, params(63)) || ''));
  // no ledger record of the decision, or one by another passkey: refused
  const r64 = newReq(64);
  craftApproval(r64, A8, { count: 0, decided: false });
  check('NEW-3: a stored passkey proof with no approval_decided in the ledger is refused', /no valid owner signature/.test(consume(r64.id, params(64)) || ''));
}
{
  // counter floor at re-verification: an approval recorded with counter 300 is fine after earlier approvals below it...
  const base = A7.count;
  const r65 = newReq(65);
  craftApproval(r65, A7, { count: base + 300 });
  check('NEW-3 control: a stored proof above the counter floor before its ledger entry is usable', consume(r65.id, params(65)) === null);
  // ...but one recorded after a higher counter (a cloned authenticator, a replayed old assertion) is refused when used; the
  // higher counter is a real assertion of this passkey recorded in the ledger (since 1.5.0 only those raise the floor)
  const zc = A7.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D, count: base + 900 });
  policy.recordApprovalDecision({ approval: 'Z-CLONE-1', paramsHash: 'x'.repeat(64), decision: 'approve', by: 'decision-link', useBy: new Date(Date.now() + USE_MS).toISOString(), passkey: { cred: e7.cred, signCount: base + 900, be: false, bs: false, ad: zc.ad, sig: zc.sig, cdjHash: cdjHashOf(zc.cdj) } });
  const r66 = newReq(66);
  craftApproval(r66, A7, { count: base + 500 });
  check('NEW-3: the counter floor applies when a stored proof is verified again at use (500 after 900 is refused)', /no valid owner signature/.test(consume(r66.id, params(66)) || ''));
  // and the proof's counter must be the one its ledger entry recorded
  const r67 = newReq(67);
  craftApproval(r67, A7, { count: base + 1000, recordCount: base + 1001 });
  check('NEW-3: a stored proof whose counter differs from the one recorded in approval_decided is refused', /no valid owner signature/.test(consume(r67.id, params(67)) || ''));
  const r68 = newReq(68);
  craftApproval(r68, A7, { count: base + 1100 });
  check('NEW-3 control: a later approval above every earlier counter is usable', consume(r68.id, params(68)) === null);
}
check('the ledger still verifies after the N-1 and NEW-3 checks', policy.verifyLedger().ok);

/* ---------- red team AH-1.5: revocation path fixes ---------- */
const msgOf = (fn) => { try { fn(); return ''; } catch (e) { return e.message || 'threw'; } };
const docAll = async () => { const o = []; await doctor({ env: process.env, out: (l) => o.push(l) }); return o.join('\n'); };
const hex16 = () => crypto.randomBytes(16).toString('hex');
{
  // F1: a record with a field String() cannot convert ({"toString":1}), in passkeys.json or appended to the ledger, must
  // not make passkey state throw (list, doctor, the decision page, revoke, enrollment, an approval in use)
  const F1 = new SoftAuth(-8, { counter: false });
  const enF1 = await enroll(F1, 'f1');
  const eF1 = passkeys.confirmEnrollment(enF1.token, { code: enF1.code, signer });
  const rA = newReq(150), gA = await openApprove(rA);
  const pA = await postPk(gA, F1.assert({ challenge: gA.challenge, rpId: 'localhost', origin: D }));
  const survive = async (tag, n) => {
    const list = msgOf(() => passkeys.listPasskeys()), revs = msgOf(() => passkeys.passkeyRevocations());
    const g = await openApprove(newReq(n));
    const t = await docAll();
    check(`F1 (${tag}): passkey list and the revocation list do not throw`, list === '' && revs === '', list || revs);
    check(`F1 (${tag}): the decision page renders with the passphrase field and the passkey button`, g.status === 200 && /name="passphrase"/.test(g.html) && g.nonce !== null, String(g.status));
    check(`F1 (${tag}): doctor still counts the usable passkeys and reports no unreadable state`, /passkey\(s\) can approve/.test(t) && !/cannot read passkey state/.test(t));
  };
  const saved = fs.readFileSync(passkeys.passkeysFile, 'utf8');
  const st = JSON.parse(saved);
  st.revocations = [...(st.revocations ?? []), { cred: { toString: 1 }, proof: { via: 'owner', sig: 'AAAA' } }, { cred: 'f'.repeat(32), label: { toString: 1 }, at: { toString: 1 }, anchor: { seq: { toString: 1 } }, proof: { via: 'owner', sig: { toString: 1 } } }];
  st.credentials.push({ cred: { toString: 1 }, label: { toString: 1 }, origin: { toString: 1 }, alg: { toString: 1 }, createdAt: { toString: 1 } });
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st));
  await survive('passkeys.json', 151);
  check('F1 (passkeys.json): the malformed entries are listed as unusable or ignored, never as revoking', passkeys.listPasskeys().some((k) => k.cred === '' && k.problem === 'malformed entry') && !passkeys.passkeyRevocations().some((x) => x.cred === 'f'.repeat(32) && x.counts));
  check('F1 (passkeys.json): the owner can still revoke (signed) by label', msgOf(() => passkeys.revokePasskey('f1', { signer })) === '' && !passkeys.activeCredentials().some((k) => k.cred === eF1.cred));
  { const cur = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')); cur.credentials = cur.credentials.filter((x) => typeof x.cred === 'string'); fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(cur)); }
  const F1b = new SoftAuth(-8, { counter: false });
  const enF1b = await enroll(F1b, 'f1b');
  const eF1b = passkeys.confirmEnrollment(enF1b.token, { code: enF1b.code, signer });
  const rB = newReq(153), gB = await openApprove(rB);
  const pB = await postPk(gB, F1b.assert({ challenge: gB.challenge, rpId: 'localhost', origin: D }));
  appendRaw({ kind: 'passkey_revoked', cred: hex16(), label: { toString: 1 }, reason: { toString: 1 }, anchor: { toString: 1 }, proof: { via: { toString: 1 } } });
  appendRaw({ kind: 'passkey_enrolled', cred: hex16(), keyHash: { toString: 1 }, label: { toString: 1 } });
  check('F1 (ledger): the ledger with those entries still verifies', policy.verifyLedger().ok);
  await survive('ledger', 154);
  check('F1 (ledger): an approved, unused passkey approval stays usable', pB.status === 200 && consume(rB.id, params(153)) === null, String(pB.status));
  const F1c = new SoftAuth(-7);
  const enF1c = await enroll(F1c, 'f1c');
  check('F1 (ledger): enrollment still works', msgOf(() => passkeys.confirmEnrollment(enF1c.token, { code: enF1c.code, signer })) === '');
  check('F1 (ledger): the owner can still revoke, signed and --unsigned', msgOf(() => passkeys.revokePasskey(eF1b.cred, { signer })) === '' && msgOf(() => passkeys.revokePasskey('f1c', { unsigned: true })) === '' && !passkeys.activeCredentials().some((k) => k.cred === eF1b.cred || k.cred === passkeys.credHash(F1c.credId)));
  check('F1: the passkey revoked first stays revoked', !passkeys.activeCredentials().some((k) => k.cred === eF1.cred));
  // a record that cannot be read at all is listed as invalid (revokes nothing) and keeps its credential from enrolling again
  const odd = 'e'.repeat(32);
  const rs = passkeys.revocationState({ revocations: [{ seq: 7, prev: 'x', cred: odd, get label() { throw new Error('unreadable'); } }] }, { credentials: [], counters: {} });
  check('F1: revocationState is total: an unreadable record is invalid, counts for nothing, and is kept from enrolling again', rs.records.length === 1 && rs.records[0].unreadable && rs.records[0].status === 'invalid' && !rs.records[0].counts && !rs.revoked.has(odd) && rs.unreadable.has(odd));
  // doctor: an exception while reading passkey state is an error row, not "no passkey can approve"
  const T = new SoftAuth(-7);
  const tSpki = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(T.cose.get(-2)), y: b64u(T.cose.get(-3)) }, format: 'jwk' }).export({ format: 'der', type: 'spki' }).toString('base64');
  const tCred = passkeys.credHash(T.credId);
  const st2 = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  const saved2 = JSON.stringify(st2);
  st2.credentials.push({ cred: tCred, credId: b64u(T.credId), publicKey: tSpki, alg: -7 });
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st2));
  const has = Set.prototype.has;
  Set.prototype.has = function (v) { if (v === tCred) throw new Error('simulated read failure'); return has.call(this, v); };
  let tDoc = '';
  try { tDoc = await docAll(); } finally { Set.prototype.has = has; }
  fs.writeFileSync(passkeys.passkeysFile, saved2);
  check('F1: doctor shows "✗ passkeys (preview): cannot read passkey state (...)" when reading it throws', /✗ passkeys \(preview\)\s+cannot read passkey state \(simulated read failure\)/.test(tDoc) && !/no passkey can approve/.test(tDoc), tDoc.split('\n').filter((l) => /passkey/.test(l)).join(' | ').slice(0, 300));
}

{
  // F2: a passkey listed twice in passkeys.json is still one passkey: offered and counted once, flagged, and every revoke
  // route works (by full id, prefix, label, --unsigned)
  const dupOf = async (label) => {
    const a = new SoftAuth(-8, { counter: false });
    const en = await enroll(a, label);
    const e = passkeys.confirmEnrollment(en.token, { code: en.code, signer });
    const st = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
    st.credentials.push({ ...st.credentials.find((x) => x.cred === e.cred) });
    fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st));
    return { a, e };
  };
  const d1 = await dupOf('dup-full');
  const g160 = await openApprove(newReq(160));
  check('F2: a passkey listed twice in passkeys.json is offered once and counted once', g160.allow.filter((x) => x === b64u(d1.a.credId)).length === 1 && passkeys.activeCredentials().filter((k) => k.cred === d1.e.cred).length === 1);
  const li = passkeys.listPasskeys().filter((k) => k.cred === d1.e.cred);
  check('F2: passkey list marks the extra copy as a duplicate', li.length === 2 && li[0].problem === null && /^duplicate entry: passkeys.json lists this passkey 2 times/.test(li[1].problem || '') && li.every((k) => k.duplicate === 2));
  const t = await docAll();
  check('F2: doctor flags the duplicate and names the full id in the fix', new RegExp(`${d1.e.cred.slice(0, 12)} \\(dup-full\\) cannot approve: duplicate entry`).test(t) && t.includes(`passkey revoke ${d1.e.cred}\``));
  const full = msgOf(() => passkeys.revokePasskey(d1.e.cred, { signer }));
  const d2 = await dupOf('dup-prefix');
  const pre = msgOf(() => passkeys.revokePasskey(d2.e.cred.slice(0, 12), { signer }));
  const d3 = await dupOf('dup-label');
  const lab = msgOf(() => passkeys.revokePasskey('dup-label', { signer }));
  const d4 = await dupOf('dup-unsigned');
  const uns = msgOf(() => passkeys.revokePasskey(d4.e.cred, { unsigned: true }));
  check('F2: a duplicated passkey is revoked by its full id, a prefix, its label and --unsigned', [full, pre, lab, uns].every((m) => m === ''), [full, pre, lab, uns].join(' | '));
  const r161 = newReq(161), g161 = await openApprove(r161);
  const p161 = await postPk(g161, d1.a.assert({ challenge: g161.challenge, rpId: 'localhost', origin: D }));
  check('F2: ... and then none of them approves', [d1, d2, d3, d4].every((d) => !passkeys.activeCredentials().some((k) => k.cred === d.e.cred)) && p161.status === 403 && /revoked/.test(p161.html) && getApproval(r161.id).status === 'pending', String(p161.status));
}
{
  // F7: the --resign fix names the full id; a revocation with the same 12-character prefix does not get in its way; the
  // label that is signed comes from the owner's own records, never from a record appended or copied by someone else
  const Q = new SoftAuth(-7);
  const enQ = await enroll(Q, 'q-real');
  const eQ = passkeys.confirmEnrollment(enQ.token, { code: enQ.code, signer });
  passkeys.revokePasskey(eQ.cred, { unsigned: true });
  appendRaw({ kind: 'passkey_revoked', cred: eQ.cred.slice(0, 12) + hex16().slice(12), label: 'other' });
  appendRaw({ kind: 'passkey_revoked', cred: eQ.cred, label: 'not-mine', proof: { via: 'owner', sig: 'AAAA' } });
  const st = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  st.revocations = [...(st.revocations ?? []), { cred: eQ.cred, label: 'not-mine-2', at: new Date().toISOString(), proof: { via: 'owner', sig: 'AAAA' } }];
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st));
  const t = await docAll();
  check('F7: doctor names the full id in the --resign fix', t.includes(`passkey revoke --resign ${eQ.cred}\``));
  check('F7: a 12-character prefix shared with another revocation is ambiguous (so the full id is what the fix prints)', /2 passkeys match/.test(msgOf(() => passkeys.revokePasskey(eQ.cred.slice(0, 12), { signer, resign: true }))));
  let s = null;
  try { s = passkeys.revokePasskey(eQ.cred, { signer, resign: true }); } catch (e) { s = { error: e.message }; }
  const ent = ledger().filter((x) => x.kind === 'passkey_revoked' && x.cred === eQ.cred && x.anchor).at(-1);
  check('F7: --resign by the full id signs the label from the enrollment, not one from an invalid or copied record', s?.signed === true && s.label === 'q-real' && ent?.label === 'q-real' && revOf(eQ.cred).some((x) => x.status === 'signed' && x.source === 'ledger' && x.label === 'q-real'), JSON.stringify(s));
}

{
  // F3: every read-modify-write of passkeys.json holds its lock and reads the store again inside it; the counter update
  // after an approval changes only the counter; a store write puts back a missing owner-signed revocation copy
  const lockFile = `${passkeys.passkeysFile}.lock`;
  const writes = [];
  const ren = fs.renameSync;
  fs.renameSync = function (from, to) { if (to === passkeys.passkeysFile) writes.push(fs.existsSync(lockFile)); return ren.apply(this, arguments); };
  let W, eW, pW;
  try {
    W = new SoftAuth(-7);
    const enW = await enroll(W, 'locked');
    eW = passkeys.confirmEnrollment(enW.token, { code: enW.code, signer });
    const rW = newReq(170), gW = await openApprove(rW);
    pW = await postPk(gW, W.assert({ challenge: gW.challenge, rpId: 'localhost', origin: D }));
  } finally { fs.renameSync = ren; }
  check('F3: enrollment and the counter update after an approval write passkeys.json only while holding its lock', pW.status === 200 && writes.length >= 2 && writes.every(Boolean), JSON.stringify(writes));
  const before = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  passkeys.notePasskeyUse(eW.cred, W.count + 50);
  const after = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  const strip = (d) => JSON.stringify({ ...d, counters: null });
  check('F3: the counter update changes the counter and nothing else', after.counters[eW.cred] === W.count + 50 && strip(after) === strip(before));
  // a store that lost its signed revocation copies (as an unlocked write used to drop them): the next store write restores them
  const lost = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  const copies = (lost.revocations ?? []).length;
  delete lost.revocations;
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(lost));
  check('F3 setup: the copy of e2\'s signed revocation is gone from passkeys.json', !revOf(e2.cred).some((x) => x.source === 'store'));
  writes.length = 0;
  fs.renameSync = function (from, to) { if (to === passkeys.passkeysFile) writes.push(fs.existsSync(lockFile)); return ren.apply(this, arguments); };
  try { passkeys.revokePasskey(eW.cred, { signer }); } finally { fs.renameSync = ren; }
  const back = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')).revocations ?? [];
  const all = passkeys.passkeyRevocations();
  const signedInLedger = [...new Set(all.filter((x) => x.source === 'ledger' && x.status === 'signed').map((x) => x.cred))];
  const signedCopies = new Set(all.filter((x) => x.source === 'store' && x.status === 'signed' && x.inLedger).map((x) => x.cred));
  check('F3: a revocation writes passkeys.json under its lock and puts back the copy of every owner-signed ledger revocation (and no other)', writes.length === 1 && writes[0] && signedInLedger.length >= 10 && signedInLedger.every((c) => signedCopies.has(c)) && back.length === signedInLedger.length && signedCopies.has(eW.cred), `${back.length} copies now, ${copies} before (one of them not owner-signed), ${signedInLedger.length} signed in the ledger`);
  check('F3: no copy is written twice', new Set(back.map((x) => x.proof?.sig)).size === back.length);
  // another holder of the lock (a live process with a fresh heartbeat): the counter update waits, then writes nothing
  const { LOCK } = await import('../src/lockfile.js');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else', started: new Date().toISOString() }));
  const wait = LOCK.waitMs;
  LOCK.waitMs = 300;
  const held = fs.readFileSync(passkeys.passkeysFile, 'utf8');
  try { passkeys.notePasskeyUse(eW.cred, W.count + 500); } finally { LOCK.waitMs = wait; }
  const unchanged = fs.readFileSync(passkeys.passkeysFile, 'utf8') === held;
  fs.rmSync(lockFile, { force: true });
  check('F3: while another writer holds the passkeys.json lock nothing is written (best effort; the ledger keeps the counter)', unchanged);
}

{
  // re-check NF-2: the passkey counter is noted after the approvals lock is released, with a short wait for the
  // passkeys.json lock (best effort: the ledger's counter is the durable one)
  const pkLock = `${passkeys.passkeysFile}.lock`, apLock = `${approvalsFile}.lock`;
  const K2 = new SoftAuth(-7);
  const enK2 = await enroll(K2, 'nf2');
  const eK2 = passkeys.confirmEnrollment(enK2.token, { code: enK2.code, signer });
  const seen = [];
  const link = fs.linkSync, open = fs.openSync;
  const watch = (p) => { if (String(p) === pkLock) seen.push(fs.existsSync(apLock)); };
  fs.linkSync = function (a, b) { watch(b); return link.apply(this, arguments); };
  fs.openSync = function (p, f) { if (f === 'wx') watch(p); return open.apply(this, arguments); };
  let p1;
  try { const r = newReq(210), g = await openApprove(r); p1 = await postPk(g, K2.assert({ challenge: g.challenge, rpId: 'localhost', origin: D })); } finally { fs.linkSync = link; fs.openSync = open; }
  check('NF-2: a passkey approval takes the passkeys.json lock only after the approvals lock is released', p1.status === 200 && seen.length >= 1 && seen.every((held) => !held), JSON.stringify(seen));
  // another live holder of the passkeys.json lock: the approval does not wait for it, and its counter is in the ledger
  fs.writeFileSync(pkLock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else', started: new Date().toISOString() }));
  const before = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')).counters?.[eK2.cred];
  const r2 = newReq(211), g2 = await openApprove(r2);
  const t0 = Date.now();
  const p2 = await postPk(g2, K2.assert({ challenge: g2.challenge, rpId: 'localhost', origin: D }));
  const ms = Date.now() - t0;
  fs.rmSync(pkLock, { force: true });
  const d2 = ledger().find((x) => x.kind === 'approval_decided' && x.approval === r2.id);
  check('NF-2: with the passkeys.json lock held elsewhere, a passkey approval answers at once (no 15 s wait), the ledger keeps its counter', p2.status === 200 && ms < 2000 && d2?.passkey?.signCount === K2.count && JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')).counters?.[eK2.cred] === before && !fs.existsSync(apLock), `${p2.status} in ${ms} ms`);
  const r3 = newReq(212), g3 = await openApprove(r3);
  const p3 = direct(g3, r3, K2.assert({ challenge: g3.challenge, rpId: 'localhost', origin: D, count: K2.count - 1 }));
  check('NF-2: the counter noted only in the ledger still sets the floor', !p3.ok && /counter went backwards/.test(p3.error), p3.error || '');
}
{
  // re-check NF-3: the passkeys.json lock held elsewhere when a revocation is recorded: the ledger revocation stands and the
  // result says passkeys.json is pending (no error for a revocation that was recorded); the next write adds the copy
  const pkLock = `${passkeys.passkeysFile}.lock`;
  const K3 = new SoftAuth(-7);
  const en3 = await enroll(K3, 'nf3');
  const e3 = passkeys.confirmEnrollment(en3.token, { code: en3.code, signer });
  const { LOCK } = await import('../src/lockfile.js');
  fs.writeFileSync(pkLock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else', started: new Date().toISOString() }));
  const wait = LOCK.waitMs;
  LOCK.waitMs = 300;
  let res = null, err = '';
  try { res = passkeys.revokePasskey(e3.cred, { signer }); } catch (e) { err = e.message; } finally { LOCK.waitMs = wait; fs.rmSync(pkLock, { force: true }); }
  const rec3 = revOf(e3.cred);
  check('NF-3: with the passkeys.json lock held, a revocation recorded in the ledger is reported as revoked, passkeys.json pending', !err && res?.cred === e3.cred && res.signed === true && /passkeys\.json is locked/.test(res.storePending ?? '') && rec3.some((x) => x.source === 'ledger' && x.status === 'signed') && !rec3.some((x) => x.source === 'store'), err || JSON.stringify(res));
  check('NF-3: ... and the passkey approves nothing from then on', !passkeys.activeCredentials().some((x) => x.cred === e3.cred));
  const K4 = new SoftAuth(-7), en4 = await enroll(K4, 'nf3-next');
  passkeys.confirmEnrollment(en4.token, { code: en4.code, signer });
  check('NF-3: the next write to passkeys.json adds the copy of that signed revocation', revOf(e3.cred).some((x) => x.source === 'store' && x.status === 'signed'));
}
{
  // F4: decide() refuses an approval when the ledger already holds a decision for that id; a deny is still recorded
  const P4 = new SoftAuth(-8, { counter: false });
  const en = await enroll(P4, 'f4');
  const e = passkeys.confirmEnrollment(en.token, { code: en.code, signer });
  const r = newReq(180), rec = getApprovalRecord(r.id), session = 'f4-session';
  const ch = passkeys.mintApprovalChallenge({ record: rec, contentDigest: decisions.contentDigest(rec), payloadFor: (u) => decisionPayload(rec.id, rec.paramsHash, u), useMin: 10, linkExp: Date.now() + 10 * 60_000, session });
  const v = direct({ nonce: ch?.nonce, session }, r, P4.assert({ challenge: ch?.challenge, rpId: 'localhost', origin: D }));
  appendRaw({ kind: 'approval_decided', approval: r.id, paramsHash: rec.paramsHash, decision: 'approve', by: 'decision-link', useBy: v.signer?.useBy, passkey: { cred: e.cred, signCount: 0, be: false, bs: false } });
  const n0 = ledger().filter((x) => x.kind === 'approval_decided' && x.approval === r.id).length;
  const refusedPk = msgOf(() => decide(r.id, 'approve', 'decision-link', { signer: v.signer }));
  const refusedOwner = msgOf(() => decide(r.id, 'approve', 'cli', { signer }));
  check('F4: with an approval_decided for the id already in the ledger, decide() approves nothing (passkey or owner key) and writes nothing', v.ok && /already has a decision recorded in the ledger/.test(refusedPk) && /already has a decision recorded in the ledger/.test(refusedOwner) && getApproval(r.id).status === 'pending' && ledger().filter((x) => x.kind === 'approval_decided' && x.approval === r.id).length === n0, refusedPk);
  const denied = msgOf(() => decide(r.id, 'deny', 'cli'));
  check('F4: ... a deny is still recorded', denied === '' && getApproval(r.id).status === 'denied' && ledger().filter((x) => x.kind === 'approval_decided' && x.approval === r.id).at(-1)?.decision === 'deny');
  const r2 = newReq(181), g2 = await openApprove(r2);
  const p2 = await postPk(g2, P4.assert({ challenge: g2.challenge, rpId: 'localhost', origin: D }));
  check('F4 control: a passkey approval with no earlier decision is recorded once and usable once', p2.status === 200 && ledger().filter((x) => x.kind === 'approval_decided' && x.approval === r2.id).length === 1 && consume(r2.id, params(181)) === null, String(p2.status));
}

{
  // F5: approval_decided records the assertion; only a counter whose recorded signature verifies with the passkey's key
  // raises the floor, so an appended entry cannot lock a passkey out
  const S5 = new SoftAuth(-8, { counter: false }); // synced: counter always 0
  const enS = await enroll(S5, 'f5-synced');
  const eS = passkeys.confirmEnrollment(enS.token, { code: enS.code, signer });
  const K5 = new SoftAuth(-7); // a counting key
  const enK = await enroll(K5, 'f5-key');
  const eK = passkeys.confirmEnrollment(enK.token, { code: enK.code, signer });
  const r1 = newReq(190), g1 = await openApprove(r1);
  const p1 = await postPk(g1, K5.assert({ challenge: g1.challenge, rpId: 'localhost', origin: D }));
  const d1 = ledger().find((x) => x.kind === 'approval_decided' && x.approval === r1.id);
  const stored1 = getApprovalRecord(r1.id).proof;
  check('F5: a passkey approval_decided records its authenticator data, signature and the client data hash (not the credential id or key)', p1.status === 200 && d1?.passkey?.ad === stored1.ad && d1.passkey.sig === stored1.sig && d1.passkey.cdjHash === cdjHashOf(stored1.cdj) && !JSON.stringify(d1).includes(b64u(K5.credId)) && !JSON.stringify(d1).includes(eK.publicKey));
  // appended entries without the assertion (the pre-1.5.0 form) after the ledger holds ones with it: counted for nothing
  const big = 4294967295;
  appendRaw({ kind: 'approval_decided', approval: 'FFFFFFFFFFFFFFFF', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eS.cred, signCount: 1 } });
  appendRaw({ kind: 'approval_decided', approval: 'EEEEEEEEEEEEEEEE', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eK.cred, signCount: big } });
  // and entries that carry an assertion whose signature is not this passkey's (another key, or another counter than signed)
  const other = new SoftAuth(-7), fake = other.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D, count: big - 1 });
  appendRaw({ kind: 'approval_decided', approval: 'DDDDDDDDDDDDDDDD', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eK.cred, signCount: big - 1, ad: fake.ad, sig: fake.sig, cdjHash: cdjHashOf(fake.cdj) } });
  const real = K5.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D });
  appendRaw({ kind: 'approval_decided', approval: 'CCCCCCCCCCCCCCCC', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eK.cred, signCount: real ? K5.count + 1000 : 0, ad: real.ad, sig: real.sig, cdjHash: cdjHashOf(real.cdj) } });
  const S8 = new SoftAuth(-8, { counter: false }), fakeS = S8.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D, count: 7 });
  appendRaw({ kind: 'approval_decided', approval: 'BBBBBBBBBBBBBBBB', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eS.cred, signCount: 7, ad: fakeS.ad, sig: fakeS.sig, cdjHash: cdjHashOf(fakeS.cdj) } });
  check('F5: the ledger with those entries still verifies', policy.verifyLedger().ok);
  const rS = newReq(191), gS = await openApprove(rS);
  const pS = await postPk(gS, S5.assert({ challenge: gS.challenge, rpId: 'localhost', origin: D }));
  check('F5: appended counters (no assertion, or one that does not verify) do not lock out a synced passkey (counter 0)', pS.status === 200, String(pS.status));
  const rK = newReq(192), gK = await openApprove(rK);
  const pK = await postPk(gK, K5.assert({ challenge: gK.challenge, rpId: 'localhost', origin: D }));
  check('F5: ... nor a counting key (2^32-1 recorded without a valid assertion)', pK.status === 200, String(pK.status));
  check('F5: both approvals are usable', consume(rS.id, params(191)) === null && consume(rK.id, params(192)) === null);
  // a real assertion of this key with a higher counter, recorded in the ledger (a cloned authenticator ran ahead): counts
  const ahead = K5.assert({ challenge: b64u(crypto.randomBytes(32)), rpId: 'localhost', origin: D, count: K5.count + 500 });
  appendRaw({ kind: 'approval_decided', approval: 'AAAAAAAAAAAAAAAA', paramsHash: '0'.repeat(64), decision: 'approve', by: 'decision-link', passkey: { cred: eK.cred, signCount: K5.count + 500, ad: ahead.ad, sig: ahead.sig, cdjHash: cdjHashOf(ahead.cdj) } });
  const rK2 = newReq(193), gK2 = await openApprove(rK2);
  const pK2 = direct(gK2, rK2, K5.assert({ challenge: gK2.challenge, rpId: 'localhost', origin: D }));
  check('F5: a higher counter the ledger proves with this passkey\'s own signature still raises the floor (clone detection)', !pK2.ok && /counter went backwards/.test(pK2.error), pK2.error || '');
  // at use: once entries record their assertion, the entry must record this one (a later entry without it is refused)
  const r6 = newReq(194);
  craftApproval(r6, S5, { count: 0, fields: false });
  const r7 = newReq(195);
  const p7 = craftApproval(r7, S5, { count: 0 });
  // another valid assertion over the same challenge (other client data), stored in place of the recorded one
  editStore(r7.id, (x) => { const alt = S5.assert({ challenge: b64u(passkeys.approvalChallenge(decisionPayload(r7.id, getApprovalRecord(r7.id).paramsHash, x.useBy), p7.c, p7.exp, p7.n)), rpId: 'localhost', origin: D, extra: { note: 'another' } }); x.proof = { ...p7, ad: alt.ad, cdj: alt.cdj, sig: alt.sig }; });
  check('F5: at use, an approval_decided without the assertion (after entries that record it) is refused', /no valid owner signature/.test(consume(r6.id, params(194)) || ''));
  check('F5: at use, a stored proof other than the assertion its approval_decided recorded is refused', /no valid owner signature/.test(consume(r7.id, params(195)) || ''));
}

{
  // F6: 20,000 forged revocation entries in the ledger and 5,000 forged copies in passkeys.json (signatures that do not
  // verify): each signature is checked once, the copies are matched with a Set, and at most 500 copies are read.
  // Measured in signature checks (crypto.verify calls) against the same reads before the forged records are written, and
  // in time only against the first page load of this process (no fixed bound in ms: those failed on loaded machines)
  const N = 20000, M = 5000;
  await openApprove(newReq(196));
  const [, , pageBase] = await measure(() => openApprove(newReq(197)));
  const [, , listBase] = await measure(() => passkeys.listPasskeys());
  const junk = Buffer.alloc(64, 9).toString('base64');
  let last = ledger().at(-1);
  const out = [];
  for (let i = 0; i < N; i++) {
    const at = new Date().toISOString();
    const e = { seq: last.seq + 1, at, day: at.slice(0, 10), kind: 'passkey_revoked', cred: hex16(), anchor: { seq: 1, hash: 'x' }, proof: { via: 'owner', sig: junk }, prev: last.hash };
    e.hash = crypto.createHash('sha256').update(canon(e)).digest('hex');
    out.push(JSON.stringify(e));
    last = e;
  }
  fs.appendFileSync(ledgerFile, `${out.join('\n')}\n`);
  const st = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  const genuine = (st.revocations ?? []).length;
  st.revocations = [...(st.revocations ?? []), ...Array.from({ length: M }, () => ({ cred: hex16(), at: 'x', proof: { via: 'owner', sig: junk } }))];
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st));
  check('F6 setup: the ledger with 20,000 more entries still verifies', policy.verifyLedger().ok);
  const [cold, g0, vCold] = await measure(() => openApprove(newReq(200)));
  const [warm, g1, vWarm] = await measure(() => openApprove(newReq(201)));
  const [warm2, , vWarm2] = await measure(() => openApprove(newReq(202)));
  const [warm3, , vWarm3] = await measure(() => openApprove(newReq(203)));
  const [list, , vList] = await measure(() => passkeys.listPasskeys());
  check('F6: with 20,000 forged ledger revocations and 5,000 forged copies, no decision page load (the first one too) and no passkey list checks a forged signature: each checks as many signatures as before they were written', g0.status === 200 && g1.status === 200 && g1.nonce !== null && vCold <= pageBase && vWarm <= pageBase && vWarm2 <= pageBase && vWarm3 <= pageBase && vList <= listBase, `signature checks per page load ${vCold}, ${vWarm}, ${vWarm2} and ${vWarm3} (${pageBase} before), passkey list ${vList} (${listBase} before)`);
  // Timing is the second line of evidence (the signature counts above are the exact one): the median of three later page
  // loads, so one garbage-collection pause on a busy runner cannot fail it on its own.
  const warmMedian = [warm, warm2, warm3].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))[1];
  check('F6: the page loads after the first (median of three), and the passkey list, take at most half its time (only the first reads the 20,000 new ledger lines)', warmMedian * 2 <= cold && list * 2 <= cold, `first ${toMs(cold)} ms, then ${toMs(warm)}, ${toMs(warm2)} and ${toMs(warm3)} ms (median ${toMs(warmMedian)}); passkey list ${toMs(list)} ms`);
  const [full1, , vFull1] = await measure(() => passkeys.passkeyRevocations());
  const [full2, , vFull2] = await measure(() => passkeys.passkeyRevocations());
  check('F6: the full revocation list (doctor, `passkey list`) checks each signature once: the first read checks each forged ledger entry and at most 500 copies, the second checks none and takes at most a quarter of the time', vFull1 >= N && vFull1 <= N + 500 + genuine && vFull2 === 0 && full2 * 4 <= full1, `${vFull1} then ${vFull2} signature checks; first ${toMs(full1)} ms, then ${toMs(full2)} ms`);
  const recs = passkeys.passkeyRevocations();
  check('F6: at most 500 passkeys.json copies are read; the rest is reported once and revokes nothing', recs.filter((x) => x.source === 'store' && !x.skipped).length === 500 && recs.filter((x) => x.skipped === genuine + M - 500).length === 1 && /more revocation records than the 500/.test(recs.find((x) => x.skipped)?.note || ''));
  check('F6: the forged entries revoke nothing (the genuine owner-signed copies still count)', !recs.some((x) => x.counts && x.status === 'invalid') && recs.filter((x) => x.source === 'ledger' && x.status === 'invalid').length >= N);
}

{
  // round 3: each read of passkey state gets its own Maps, Sets and arrays, and the records in them are frozen: a caller
  // cannot change what the next read returns (also when no ledger line was added in between)
  policy.ledgerPasskeys();
  const x = policy.ledgerPasskeys();
  const cred = [...x.revokedAny][0], enr = [...x.enrolled.keys()][0];
  x.revokedAny.delete(cred); x.enrolled.delete(enr); x.revocations.length = 0; x.decided.clear();
  let threw = false;
  try { const y0 = policy.ledgerPasskeys(); y0.enrolled.get(enr).signCount = 1e9; } catch { threw = true; }
  const y = policy.ledgerPasskeys();
  check('round 3: changing one read of passkey state changes nothing the next read returns (Maps, Sets, arrays copied; records frozen)', Boolean(cred && enr) && y.revokedAny.has(cred) && y.enrolled.has(enr) && y.revocations.length > 0 && y.decided.size > 0 && threw && y.enrolled.get(enr).signCount < 1e9);
}

{
  // re-check NF-5: 500 well-typed records placed first in passkeys.json would push the owner's own signed copies past the
  // ones that are read; the next write puts the copies of owner-signed ledger revocations first again
  const st = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8'));
  const junk = Buffer.alloc(64, 5).toString('base64');
  st.revocations = [...Array.from({ length: 500 }, () => ({ cred: hex16(), label: '', reason: null, at: new Date().toISOString(), anchor: { seq: 1, hash: 'x' }, proof: { via: 'owner', sig: junk } })), ...(st.revocations ?? [])];
  fs.writeFileSync(passkeys.passkeysFile, JSON.stringify(st));
  const signedLedger = () => [...new Set(passkeys.passkeyRevocations().filter((x) => x.source === 'ledger' && x.status === 'signed').map((x) => x.cred))];
  const copied = () => new Set(passkeys.passkeyRevocations().filter((x) => x.source === 'store' && x.status === 'signed' && x.inLedger).map((x) => x.cred));
  const before = copied();
  const K5b = new SoftAuth(-7), en5 = await enroll(K5b, 'nf5');
  passkeys.confirmEnrollment(en5.token, { code: en5.code, signer });
  const after = copied(), want = signedLedger();
  const head = JSON.parse(fs.readFileSync(passkeys.passkeysFile, 'utf8')).revocations.slice(0, want.length);
  check('NF-5: after a write, the copies of owner-signed ledger revocations come first in passkeys.json and are read again', before.size === 0 && want.length >= 10 && want.every((c) => after.has(c)) && head.every((x) => x.proof?.sig !== junk), `${before.size} read before, ${after.size} of ${want.length} after`);
}

{
  // re-check NF-4: 60,000 forged revocation entries aimed at a passkey that can approve (checked on the approval path, never
  // counting): each signature is verified once and kept, so after the first load no page checks them again. Measured as
  // in F6: signature checks against the same page load and POST before the forged entries are written, time only against
  // the first page load of this process
  const K6 = new SoftAuth(-7), en6 = await enroll(K6, 'nf4');
  const e6 = passkeys.confirmEnrollment(en6.token, { code: en6.code, signer });
  await openApprove(newReq(216));
  const [, , pageBase] = await measure(() => openApprove(newReq(217)));
  // the second of two approvals is the baseline: each POST also checks, once, the assertion the previous approval of this
  // passkey recorded in the ledger (its counter floor), as the POST after the forged entries does
  const r4 = newReq(215), g4 = await openApprove(r4);
  const p4 = await postPk(g4, K6.assert({ challenge: g4.challenge, rpId: 'localhost', origin: D }));
  const r5 = newReq(218), g5 = await openApprove(r5);
  const [, p5, postBase] = await measure(() => postPk(g5, K6.assert({ challenge: g5.challenge, rpId: 'localhost', origin: D })));
  const N = 60000, junk = Buffer.alloc(64, 7).toString('base64');
  let last = ledger().at(-1);
  const out = [];
  for (let i = 0; i < N; i++) {
    const at = new Date().toISOString();
    const e = { seq: last.seq + 1, at, day: at.slice(0, 10), kind: 'passkey_revoked', cred: e6.cred, anchor: { seq: last.seq, hash: last.hash }, proof: { via: 'owner', sig: junk }, prev: last.hash };
    e.hash = crypto.createHash('sha256').update(canon(e)).digest('hex');
    out.push(JSON.stringify(e));
    last = e;
  }
  fs.appendFileSync(ledgerFile, `${out.join('\n')}\n`);
  out.length = 0;
  const [cold, g0, vCold] = await measure(() => openApprove(newReq(220)));
  const [warm, g1, vWarm] = await measure(() => openApprove(newReq(221)));
  const [warm2, g2, vWarm2] = await measure(() => openApprove(newReq(222)));
  const [warm3, , vWarm3] = await measure(() => openApprove(newReq(223)));
  const heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
  check('NF-4: with 60,000 forged revocations of a passkey that can approve, the first page load checks each once; the next ones check none of them again (as many signatures as a page load before they were written) and take at most a quarter of its time', p4.status === 200 && p5.status === 200 && g0.status === 200 && g1.status === 200 && g2.nonce !== null && vCold >= N && vWarm <= pageBase && vWarm2 <= pageBase && vWarm3 <= pageBase && Math.max(warm, warm2, warm3) * 4 <= cold, `signature checks ${vCold}, then ${vWarm}, ${vWarm2} and ${vWarm3} (${pageBase} before); first ${toMs(cold)} ms, then ${toMs(warm)}, ${toMs(warm2)} and ${toMs(warm3)} ms; heap ${heapMb} MB`);
  const r6 = newReq(224), g6 = await openApprove(r6);
  const [post, p6, vPost] = await measure(() => postPk(g6, K6.assert({ challenge: g6.challenge, rpId: 'localhost', origin: D })));
  check('NF-4: the forged entries revoke nothing: that passkey still approves, at once (no more signature checks than its approval before they were written, at most a quarter of the first page load\'s time)', p6.status === 200 && vPost <= postBase && post * 4 <= cold, `${p6.status} in ${toMs(post)} ms with ${vPost} signature checks (${postBase} before)`);
  // what is kept between reads never vouches for a changed line: an earlier line edited in place fails verification
  const whole = fs.readFileSync(ledgerFile, 'utf8'), ls = whole.split('\n');
  const mid = Math.floor(ls.length / 2);
  const was = ls[mid];
  ls[mid] = ls[mid].replace('"kind":"passkey_revoked"', '"kind":"passkey_revokeD"'); // the same length, an earlier line
  fs.writeFileSync(ledgerFile, ls.join('\n'));
  const broken = passkeys.passkeyRevocations();
  fs.writeFileSync(ledgerFile, whole);
  check('NF-4: a ledger line changed after a read (same length, earlier in the file) is verified again: passkey state fails closed, and reads again once restored', ls[mid].length === was.length && ls[mid] !== was && broken === null && Array.isArray(passkeys.passkeyRevocations()) && passkeys.activeCredentials().length >= 1);
}

/* ---------- the default (no opt-out, no owner key), in a child process ---------- */
const childEnv = { ...startEnv }; delete childEnv.LEEWAY_UNKEYED_OWNER;
const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--no-opt-out'], { env: childEnv, encoding: 'utf8', timeout: 120_000 });
process.stdout.write(child.stdout || '');
const childCounts = /(\d+) passed, (\d+) failed\s*$/.exec(child.stdout || '');
check('the default checks (no opt-out, no owner key) ran in a child and passed', child.status === 0 && childCounts && Number(childCounts[1]) > 0 && childCounts[2] === '0', `${child.status ?? child.signal} ${(child.stderr || '').trim().slice(0, 300)}`);

await finish(dsrv);
} // the parent's run (no --no-opt-out)
