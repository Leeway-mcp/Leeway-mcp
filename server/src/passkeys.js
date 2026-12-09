// Passkey (WebAuthn) approvals: PREVIEW, off unless LEEWAY_PASSKEY=preview (environment only). Design and limits:
// docs/design/passkey-approvals.md. One internal red team so far (AH, fixed); it needs a re-check before it leaves preview.
//
// What it adds. On a decision link's confirmation page (decisions.js), the owner can approve with a passkey on the device
// they hold (Face ID, Touch ID, Windows Hello, a security key, or a phone through the browser's QR / hybrid flow) instead
// of typing the owner passphrase (owner key on) or the 4-character code (no owner key). Denying is unchanged.
//
// What the passkey signs. A WebAuthn challenge the server derives, never one the page or the agent picks:
//   challenge = SHA-256("leeway-passkey-approval-v1\0" + canonical({ v: 1, payload, c, exp, n }))
//     payload  the approval decision payload an owner signature covers (approvals.js decisionPayload: the approval id,
//              its paramsHash, decision "approve" and the use-by time, fixed when the page is opened)
//     c        the digest of what the page shows (decisions.js contentDigest: summary, value, reasons, counterparty,
//              agent, expiry, details)
//     exp      when this challenge stops working: at most 5 minutes, never after the link or the request expires
//     n        a random nonce, remembered by this process until it is used once (or expires)
// The assertion must come from the exact origin of LEEWAY_DECISION_BASE_URL, for the RP ID of its host, with user
// presence and user verification, from a passkey enrolled here (and, with an owner key, signed by it at enrollment), not
// revoked in the ledger, with a signature counter that moved forward when the authenticator keeps one.
//
// With an owner key, the assertion is stored as the approval's proof ({via: "passkey"}) and verified again when the
// approval is used (approvals.js unusable), like an owner signature: editing approvals.json does nothing, and revoking
// the passkey voids an approved request that was not used yet. Team mode: unchanged, a link (passkey or not) only denies.
//
// Enrollment (owner only): `leeway-mcp passkey add` in a terminal (TTY; with an owner key, the owner passphrase) prints a
// one-time link (10 minutes) to /passkey/enroll on the decision endpoint. The browser creates the passkey there; the page
// shows a code (an HMAC keyed by the one-time link token over the new credential), and the owner types it back in. Only then is the
// passkey recorded: in the ledger first (passkey_enrolled), then in passkeys.json, signed with the owner key when one is
// configured. `leeway-mcp passkey revoke <id>` records passkey_revoked in the ledger: a revoked passkey never comes back,
// whatever passkeys.json says.
//
//   LEEWAY_PASSKEY=preview                         env only; anything else (or unset) leaves passkeys off
//   LEEWAY_PASSKEYS=~/.leeway-mcp/passkeys.json    env only; the enrolled passkeys (public keys only, nothing secret)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { ownerKeyConfigured, signAsOwner, verifyProof } from './owner.js';
import { recordPasskeyEvent, ledgerPasskeys } from './policy.js';
import { verifyRegistration, verifyAssertion, fromB64u, b64u, spkiToKey, ALGS } from './webauthn.js';

const env = process.env;
export const passkeysFile = env.LEEWAY_PASSKEYS || path.join(os.homedir(), '.leeway-mcp', 'passkeys.json');
export const enrollFile = `${passkeysFile.replace(/\.json$/i, '')}.enroll.json`;
// open challenges: at most MAX_PER_ID per request (the oldest of THAT request goes first), at most MAX_CHALLENGES in all
// (then no new one is minted: one request's page loads never push out another request's challenge; red team AH-6)
const CHALLENGE_TTL_MS = 5 * 60_000, ENROLL_TTL_MS = 10 * 60_000, MAX_CHALLENGES = 5000, MAX_PER_ID = 8;
const CRED_RE = /^[0-9a-f]{32}$/;
const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;

/** True when passkey approvals are on (LEEWAY_PASSKEY=preview). */
export const passkeyPreview = () => String(env.LEEWAY_PASSKEY ?? '').trim() === 'preview';
/** Why LEEWAY_PASSKEY has a value that leaves passkeys off, or null. */
export function passkeySettingError() {
  const v = String(env.LEEWAY_PASSKEY ?? '').trim();
  return v && v !== 'preview' && v !== 'off' ? `LEEWAY_PASSKEY=${v.slice(0, 20)} is neither "preview" nor "off": passkey approvals stay off` : null;
}

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
/** The credential id hash the ledger and passkeys.json use: 128 bits of SHA-256(credential id), hex. */
export const credHash = (credId) => sha256(credId).toString('hex').slice(0, 32);
const keyHash = (spkiB64) => sha256(Buffer.from(String(spkiB64), 'base64')).toString('hex').slice(0, 32);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/**
 * The relying party for this server: the RP ID (host of LEEWAY_DECISION_BASE_URL) and the one origin assertions must
 * come from. Browsers allow WebAuthn only in a secure context and never on an IP address: https on a domain, or
 * http://localhost on this machine. Returns { rpId, origin } or { error }.
 */
export function passkeyRp(base = (env.LEEWAY_DECISION_BASE_URL || '').trim().replace(/\/+$/, '')) {
  let u;
  try { u = new URL(base); } catch { return { error: 'LEEWAY_DECISION_BASE_URL is not set (passkeys are used on the decision link page)' }; }
  if (u.username || u.password) return { error: 'LEEWAY_DECISION_BASE_URL carries credentials' };
  const host = u.hostname.toLowerCase();
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) return { error: `${u.origin} is an IP address: browsers allow passkeys only on a domain name (use https://<your domain>, or http://localhost:<port> on this machine)` };
  if (u.protocol === 'https:') return { rpId: host, origin: u.origin, base: base };
  if (u.protocol === 'http:' && host === 'localhost') return { rpId: host, origin: u.origin, base: base };
  return { error: `${u.origin} is plain http on another host than localhost: passkeys need https (or http://localhost on this machine)` };
}

/* ---------------- store ---------------- */

function readStore() {
  try {
    const d = JSON.parse(fs.readFileSync(passkeysFile, 'utf8'));
    return { v: 1, credentials: Array.isArray(d?.credentials) ? d.credentials.filter((e) => e && typeof e === 'object') : [], counters: d?.counters && typeof d.counters === 'object' && !Array.isArray(d.counters) ? d.counters : {} };
  } catch { return { v: 1, credentials: [], counters: {} }; }
}
function writeJson(file, d) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const writeStore = (d) => writeJson(passkeysFile, d);

/** What the owner key signs when a passkey is enrolled (owner key configured). */
export const enrollPayload = (e) => ({ t: 'leeway-passkey', v: 2, cred: e.cred, credId: e.credId, publicKey: e.publicKey, alg: e.alg, rpId: e.rpId, origin: e.origin, label: e.label, createdAt: e.createdAt, signCount: e.signCount ?? 0, be: !!e.be, bs: !!e.bs });

/** Why stored passkey `e` cannot approve on this server, or null. `led` is ledgerPasskeys(), `rp` passkeyRp(). */
function credentialProblem(e, led, rp) {
  if (!e || typeof e.credId !== 'string' || !CRED_RE.test(String(e.cred)) || typeof e.publicKey !== 'string' || ![ALGS.ES256, ALGS.EdDSA].includes(e.alg)) return 'malformed entry';
  try { if (credHash(fromB64u(e.credId, 'credential id', 1400)) !== e.cred) return 'credential id hash mismatch'; spkiToKey(e.publicKey, e.alg); } catch { return 'malformed entry'; }
  if (!led) return 'the ledger fails verification or went backwards';
  if (led.revoked.has(e.cred)) return 'revoked';
  if (led.enrolled.get(e.cred)?.keyHash !== keyHash(e.publicKey)) return 'not recorded in the ledger (passkey_enrolled)';
  if (ownerKeyConfigured() && !(e.proof?.via === 'owner' && verifyProof(enrollPayload(e), e.proof))) return 'not signed with the owner key';
  if (rp.error) return rp.error;
  if (e.rpId !== rp.rpId || e.origin !== rp.origin) return `enrolled for ${String(e.origin).slice(0, 80)}, the decision page is ${rp.origin}`;
  return null;
}

/** Every stored passkey with why it cannot approve (null: it can). For the CLI and doctor. */
export function listPasskeys() {
  const led = ledgerPasskeys(), rp = passkeyRp();
  return readStore().credentials.map((e) => {
    // backup state seen on the latest approval against the one at enrollment (red team N-2): shown, not refused
    const last = led?.flags.get(String(e.cred));
    const flagsChanged = last && e.be && last.bs !== !!e.bs ? (last.bs ? 'now backed up (synced to a cloud account) since enrollment' : 'no longer backed up since enrollment') : null;
    return { cred: String(e.cred ?? ''), label: String(e.label ?? ''), alg: e.alg === ALGS.ES256 ? 'ES256' : e.alg === ALGS.EdDSA ? 'EdDSA' : String(e.alg), createdAt: e.createdAt ?? null, origin: e.origin ?? null, synced: e.be ? (e.bs ? 'synced' : 'sync-capable') : 'device-bound', flagsChanged, problem: credentialProblem(e, led, rp) };
  });
}
/** The passkeys that can approve right now (preview on), or []. */
export function activeCredentials(rp = passkeyRp()) {
  if (!passkeyPreview() || rp.error) return [];
  const led = ledgerPasskeys();
  return readStore().credentials.filter((e) => !credentialProblem(e, led, rp));
}

/* ---------------- approval challenges ---------------- */

/** The challenge bytes for one approval (see the header). */
export const approvalChallenge = (payload, c, exp, n) => sha256(Buffer.from(`leeway-passkey-approval-v1\0${canonical({ v: 1, payload, c, exp, n })}`));
const challenges = new Map(); // nonce -> { id, useBy, exp, c, sid }
const sidOf = (session) => sha256(Buffer.from(`leeway-passkey-session-v1\0${String(session ?? '')}`)).toString('hex');
/** Room for one more challenge of request `id`, or false (then none is minted). */
function makeRoom(id, now) {
  for (const [n, ch] of challenges) if (now > ch.exp) challenges.delete(n);
  const mine = [...challenges].filter(([, ch]) => ch.id === id);
  while (mine.length >= MAX_PER_ID) challenges.delete(mine.shift()[0]);
  return challenges.size < MAX_CHALLENGES;
}
/** Forgets a challenge without checking anything (a POST refused before the passkey check: red team AH-3). */
export function discardChallenge(nonce) { if (nonce != null) challenges.delete(String(nonce)); }
/** How many challenges are open (tests). */
export const openChallenges = (id = null) => [...challenges.values()].filter((ch) => id == null || ch.id === id).length;

/**
 * A fresh challenge for the confirmation page of `record`, or null when passkeys cannot approve here (preview off, no
 * usable base URL, no passkey). `payloadFor(useBy)` builds the approval decision payload; `useMin` is
 * LEEWAY_APPROVAL_USE_MIN; `linkExp` is when the decision link expires.
 */
export function mintApprovalChallenge({ record, contentDigest, payloadFor, useMin, linkExp, session, now = Date.now() }) {
  if (!passkeyPreview()) return null;
  const rp = passkeyRp();
  const creds = activeCredentials(rp);
  if (!creds.length) return null;
  if (typeof session !== 'string' || !session) return null;
  if (!makeRoom(record.id, now)) return null;
  const n = b64u(crypto.randomBytes(18));
  const useBy = new Date(now + useMin * 60_000).toISOString();
  const exp = Math.min(now + CHALLENGE_TTL_MS, Number(linkExp), Date.parse(record.expiresAt));
  if (!(exp > now)) return null;
  // bound to the page session that showed it (the CSRF cookie nonce): another session cannot post it (red team AH-3)
  challenges.set(n, { id: record.id, useBy, exp, c: contentDigest, sid: sidOf(session) });
  return { nonce: n, challenge: b64u(approvalChallenge(payloadFor(useBy), contentDigest, exp, n)), rpId: rp.rpId, allow: creds.map((e) => e.credId), exp };
}

/**
 * Checks a passkey assertion posted from the confirmation page of `record`. The challenge is used up whatever the
 * outcome. Returns { ok: true, signer } (signer goes to approvals.js decide) or { ok: false, error, counted }.
 * `counted: false`: the challenge was unknown, expired, for another request or from another page session; that is not a
 * wrong attempt (it proves nothing about a passkey, and counting it would let anyone lock link approvals: AH-6).
 * `form`: { nonce, id, ad, cdj, sig } as posted (base64url); `session`: the page session's cookie nonce.
 */
export function verifyApprovalAssertion({ record, contentDigest, payloadFor, form, session, now = Date.now() }) {
  const fail = (error) => ({ ok: false, error, counted: true });
  const stale = (error) => ({ ok: false, error, counted: false });
  if (!passkeyPreview()) return fail('Passkey approvals are off on this server.');
  const nonce = String(form.nonce ?? '');
  const ch = challenges.get(nonce);
  challenges.delete(nonce); // single use, also when the check below fails
  if (!ch) return stale('This passkey challenge is unknown or was already used: open the link again.');
  if (ch.id !== record.id) return stale('This passkey challenge was issued for another request: open the link again.');
  if (!(now <= ch.exp)) return stale('This passkey challenge expired: open the link again.');
  if (!same(ch.sid, sidOf(session))) return stale('This passkey challenge belongs to another page: open the link again.');
  if (!same(ch.c, contentDigest)) return fail('The request changed after this page was opened: nothing was decided.');
  const rp = passkeyRp();
  if (rp.error) return fail(`Passkeys cannot be used here: ${rp.error}.`);
  let credId, ad, cdj, sig;
  try { credId = fromB64u(form.id, 'credential id', 1400); ad = fromB64u(form.ad, 'authenticator data', 2048); cdj = fromB64u(form.cdj, 'client data', 2800); sig = fromB64u(form.sig, 'signature', 200); } catch (e) { return fail(`The passkey response is malformed (${e.message}).`); }
  const cred = credHash(credId);
  const led = ledgerPasskeys();
  if (!led) return fail('The ledger fails verification or went backwards: passkeys approve nothing until the owner checks it.');
  const store = readStore();
  const e = store.credentials.find((x) => x.cred === cred);
  if (!e) return fail(led.revoked.has(cred) ? 'This passkey was revoked.' : 'This passkey is not enrolled on this server.');
  const why = credentialProblem(e, led, rp);
  if (why) return fail(`This passkey cannot approve: ${why}.`);
  // the counter floor: the highest of the registration's counter (red team AH-4), the store and the ledger
  const n0 = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const stored = Math.max(n0(store.counters[cred]), n0(led.counters.get(cred)), n0(e.signCount), n0(led.enrolled.get(cred)?.signCount));
  let r;
  try {
    r = verifyAssertion({ authenticatorData: ad, clientDataJSON: cdj, signature: sig, challenge: approvalChallenge(payloadFor(ch.useBy), ch.c, ch.exp, nonce), rpId: rp.rpId, origin: rp.origin, publicKey: e.publicKey, alg: e.alg, storedSignCount: stored });
  } catch (err) { return fail(`The passkey did not approve: ${err.message}.`); }
  // backup eligibility is fixed for a credential's life: a change means another credential behind the same id (N-2)
  if (r.be !== !!e.be) return fail(`The passkey did not approve: its backup eligibility changed since enrollment (${e.be ? 'was' : 'was not'} sync-capable).`);
  return { ok: true, signer: { via: 'passkey', useBy: ch.useBy, signCount: r.signCount, be: r.be, bs: r.bs, proof: { via: 'passkey', v: 1, cred, ad: b64u(ad), cdj: b64u(cdj), sig: b64u(sig), c: ch.c, exp: ch.exp, n: nonce } } };
}

/**
 * True when `proof` is a passkey assertion over this approval decision payload, from a passkey that can approve now.
 * Used when the decision is written and again when the approval is used (approvals.js). False with the preview off.
 */
export function verifyPasskeyProof(payload, proof) {
  if (!passkeyPreview() || !proof || proof.via !== 'passkey' || proof.v !== 1 || payload?.t !== 'leeway-approval' || payload?.decision !== 'approve') return false;
  try {
    if (!CRED_RE.test(String(proof.cred)) || typeof proof.c !== 'string' || typeof proof.n !== 'string' || !Number.isSafeInteger(proof.exp)) return false;
    if (!(proof.exp <= Date.parse(payload.useBy))) return false;
    const rp = passkeyRp();
    const led = ledgerPasskeys();
    const e = readStore().credentials.find((x) => x.cred === proof.cred);
    if (!e || credentialProblem(e, led, rp)) return false;
    verifyAssertion({ authenticatorData: fromB64u(proof.ad, 'authenticator data', 2048), clientDataJSON: fromB64u(proof.cdj, 'client data', 2800), signature: fromB64u(proof.sig, 'signature', 200), challenge: approvalChallenge(payload, proof.c, proof.exp, proof.n), rpId: rp.rpId, origin: rp.origin, publicKey: e.publicKey, alg: e.alg, storedSignCount: null });
    return true;
  } catch { return false; }
}

/** After an approval: remembers the highest counter seen (the ledger's approval_decided entry is the durable copy). */
export function notePasskeyUse(cred, signCount) {
  try {
    const d = readStore();
    if (!(signCount > (Number(d.counters[cred]) || 0))) return;
    d.counters[cred] = signCount;
    writeStore(d);
  } catch { /* best effort: the ledger holds the counter too */ }
}

/* ---------------- enrollment ---------------- */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/**
 * The code the enrollment page shows and the owner types back (50 bits, XXXXX-XXXXX). An HMAC keyed by the one-time
 * enrollment token over everything the CLI then signs: the credential id, public key, algorithm, the enrollment
 * challenge, the registration counter and backup flags. The token is only in the link (the server gets it with the
 * POST) and in the CLI's memory; the pending file holds its hash. So a process that can read and write the pending
 * file cannot make a substituted credential produce the code the owner sees (red team AH-1).
 */
export const enrollCode = (token, { credId, publicKey, alg, challenge, signCount = 0, be = false, bs = false }) => {
  const h = crypto.createHmac('sha256', Buffer.from(String(token))).update(`leeway-passkey-code-v2\0${credId}\0${publicKey}\0${alg}\0${challenge}\0${signCount}\0${be ? 1 : 0}\0${bs ? 1 : 0}`).digest();
  const s = [...h.subarray(0, 10)].map((b) => CODE_ALPHABET[b % 32]).join(''); // 256 = 8 x 32: no bias
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
const readEnroll = () => { try { return JSON.parse(fs.readFileSync(enrollFile, 'utf8')); } catch { return null; } };

/**
 * Starts an enrollment (owner CLI, after the TTY and passphrase checks): writes the one-time pending record and returns
 * the link to open. A new enrollment replaces one still pending.
 */
export function beginEnrollment({ label = 'passkey', now = Date.now() } = {}) {
  if (!passkeyPreview()) throw new Error('passkey approvals are a preview: set LEEWAY_PASSKEY=preview in the environment of this command and of the server first');
  const rp = passkeyRp();
  if (rp.error) throw new Error(rp.error);
  if (!LABEL_RE.test(String(label))) throw new Error('the label must be 1-40 letters, digits, spaces or ._\'()-');
  const token = b64u(crypto.randomBytes(32));
  const exp = now + ENROLL_TTL_MS;
  writeJson(enrollFile, { v: 1, tokenHash: sha256(token).toString('hex'), label: String(label), rpId: rp.rpId, origin: rp.origin, challenge: b64u(crypto.randomBytes(32)), userId: b64u(crypto.randomBytes(16)), exp, state: 'waiting' });
  return { url: `${rp.base}/passkey/enroll?t=${token}`, token, exp };
}

/** The pending enrollment a link token opens: { ok: true, pending } or { ok: false, code, error }. */
export function enrollmentFor(token, now = Date.now()) {
  if (!passkeyPreview()) return { ok: false, code: 404, error: 'not found' };
  const p = readEnroll();
  if (!p || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || !same(p.tokenHash, sha256(token).toString('hex'))) return { ok: false, code: 403, error: 'This enrollment link is not valid. Run `leeway-mcp passkey add` again.' };
  if (!(now <= p.exp)) return { ok: false, code: 410, error: 'This enrollment link expired. Run `leeway-mcp passkey add` again.' };
  if (p.state !== 'waiting') return { ok: false, code: 409, error: 'This enrollment link was already used.' };
  const rp = passkeyRp();
  if (rp.error || rp.rpId !== p.rpId || rp.origin !== p.origin) return { ok: false, code: 409, error: 'The decision address changed since this enrollment started. Run `leeway-mcp passkey add` again.' };
  const existing = readStore().credentials.map((e) => e.credId).filter((x) => typeof x === 'string');
  return { ok: true, pending: { ...p, exclude: existing } };
}

/**
 * The browser's registration response for the pending enrollment (decision endpoint, POST). Verifies it (origin, RP ID,
 * challenge, user verification, ES256 or EdDSA) and stores the result for the waiting CLI. Single use.
 * Returns { ok: true, code } (the code the page shows) or { ok: false, code: httpStatus, error }.
 */
export function completeRegistration(token, { attestationObject, clientDataJSON }, now = Date.now()) {
  const c = enrollmentFor(token, now);
  if (!c.ok) return c;
  const p = c.pending;
  // the link is used up before the response is checked: a second try needs a new `passkey add`
  writeJson(enrollFile, { ...readEnroll(), state: 'used' });
  let r;
  try {
    r = verifyRegistration({ attestationObject: fromB64u(attestationObject, 'attestation object', 12000), clientDataJSON: fromB64u(clientDataJSON, 'client data', 2800), challenge: fromB64u(p.challenge, 'challenge'), rpId: p.rpId, origin: p.origin });
  } catch (e) {
    // the waiting CLI stops at once instead of waiting for the link to expire
    writeJson(enrollFile, { ...readEnroll(), state: 'failed', error: String(e.message).slice(0, 160) });
    return { ok: false, code: 400, error: `The passkey was not accepted: ${e.message}. Run \`leeway-mcp passkey add\` again.` };
  }
  const credId = b64u(r.credId);
  const registered = { credId, publicKey: r.publicKey, alg: r.alg, signCount: r.signCount, uv: r.uv, be: r.be, bs: r.bs, aaguid: r.aaguid, fmt: r.fmt, at: new Date(now).toISOString() };
  writeJson(enrollFile, { ...readEnroll(), state: 'registered', registered });
  return { ok: true, code: enrollCode(token, { credId, publicKey: r.publicKey, alg: r.alg, challenge: p.challenge, signCount: r.signCount, be: r.be, bs: r.bs }) };
}

/** Waits (CLI) until the browser registered a passkey for this enrollment. Resolves with the registration, or throws. */
export async function awaitRegistration(token, { pollMs = 1000, now = () => Date.now() } = {}) {
  const tokenHash = sha256(String(token)).toString('hex');
  for (;;) {
    const p = readEnroll();
    if (!p || !same(p.tokenHash, tokenHash)) throw new Error('the enrollment was replaced or removed: run `leeway-mcp passkey add` again');
    if (p.state === 'registered' && p.registered) return p.registered;
    if (p.state === 'failed') throw new Error(`the browser's passkey was refused (${p.error || 'unknown reason'}): nothing was enrolled; run \`leeway-mcp passkey add\` again`);
    if (now() > p.exp) throw new Error('the enrollment link expired before a passkey was registered');
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
}

/**
 * Finishes an enrollment (owner CLI): the code the owner typed must be the one the page showed (enrollCode: keyed by the
 * token this CLI holds, over the registration now in the pending file). Records passkey_enrolled in the ledger, then the passkey in
 * passkeys.json, signed with the owner key when one is configured. Returns the stored entry.
 */
export function confirmEnrollment(token, { code, signer = null, now = Date.now() } = {}) {
  const p = readEnroll();
  if (!p || !same(p.tokenHash, sha256(String(token)).toString('hex')) || p.state !== 'registered' || !p.registered) throw new Error('no registered passkey for this enrollment: nothing was enrolled');
  const reg = p.registered;
  const want = enrollCode(token, { credId: reg.credId, publicKey: reg.publicKey, alg: reg.alg, challenge: p.challenge, signCount: reg.signCount, be: !!reg.be, bs: !!reg.bs });
  if (!same(String(code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''), want.replace('-', ''))) throw new Error('the code does not match the one on the enrollment page: nothing was enrolled (if you did not open the link yourself, someone else did: run `leeway-mcp passkey add` again)');
  if (ownerKeyConfigured() && (!signer || typeof signer !== 'object')) throw new Error('an owner key is configured: enrolling a passkey needs the owner passphrase');
  const credIdBuf = fromB64u(reg.credId, 'credential id', 1400);
  const e = { v: 1, cred: credHash(credIdBuf), credId: reg.credId, publicKey: reg.publicKey, alg: reg.alg, rpId: p.rpId, origin: p.origin, label: p.label, uv: !!reg.uv, be: !!reg.be, bs: !!reg.bs, signCount: Number.isSafeInteger(reg.signCount) && reg.signCount >= 0 ? reg.signCount : 0, aaguid: String(reg.aaguid ?? '').slice(0, 32), fmt: String(reg.fmt ?? '').slice(0, 32), createdAt: new Date(now).toISOString() };
  spkiToKey(e.publicKey, e.alg);
  const led = ledgerPasskeys();
  if (!led) throw new Error('the ledger fails verification or went backwards: nothing was enrolled');
  if (led.revoked.has(e.cred)) throw new Error('this passkey was revoked before: create a new one');
  const store = readStore();
  if (store.credentials.some((x) => x.cred === e.cred) || led.enrolled.has(e.cred)) throw new Error('this passkey is already enrolled');
  if (ownerKeyConfigured()) e.proof = { via: 'owner', sig: signAsOwner(signer, enrollPayload(e)) };
  recordPasskeyEvent('passkey_enrolled', { cred: e.cred, keyHash: keyHash(e.publicKey), alg: e.alg, label: e.label, be: e.be, bs: e.bs, signCount: e.signCount }, now);
  store.credentials.push(e);
  writeStore(store);
  try { fs.rmSync(enrollFile, { force: true }); } catch { /* best effort */ }
  return e;
}

/**
 * Revokes a passkey (owner CLI, TTY): by its id (the credential id hash, or a unique prefix of 6+ characters) or its
 * label. Records passkey_revoked in the ledger first, then removes it from passkeys.json. Revoking needs no passphrase:
 * it only takes a way to approve away. Returns { cred, label }.
 */
export function revokePasskey(ref, { reason = null, now = Date.now() } = {}) {
  const r = String(ref ?? '').trim();
  if (!r) throw new Error('usage: leeway-mcp passkey revoke <id or label>');
  const store = readStore();
  let hits = store.credentials.filter((e) => typeof e.cred === 'string' && (r.length >= 6 && e.cred.startsWith(r.toLowerCase())));
  if (!hits.length) hits = store.credentials.filter((e) => e.label === r);
  const led = ledgerPasskeys();
  // a passkey known only to the ledger (passkeys.json lost or replaced): revoke it by its full id
  if (!hits.length && CRED_RE.test(r) && led?.enrolled.has(r)) hits = [{ cred: r, label: '' }];
  if (!hits.length) throw new Error(`no passkey matches ${r}`);
  if (hits.length > 1) throw new Error(`${hits.length} passkeys match ${r}: use more of the id`);
  const [e] = hits;
  if (led?.revoked.has(e.cred)) throw new Error(`passkey ${e.cred} is already revoked`);
  recordPasskeyEvent('passkey_revoked', { cred: e.cred, reason }, now);
  store.credentials = store.credentials.filter((x) => x.cred !== e.cred);
  delete store.counters[e.cred];
  writeStore(store);
  return { cred: e.cred, label: e.label ?? '' };
}
