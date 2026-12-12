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
// whatever passkeys.json says. With an owner key (since 1.5.0, red team N-1) the revocation is signed with it, over the
// credential id hash, label, time and the ledger head it follows, and a copy is kept in passkeys.json; see revocationState
// for which revocation entries count.
//
//   LEEWAY_PASSKEY=preview                         env only; anything else (or unset) leaves passkeys off
//   LEEWAY_PASSKEYS=~/.leeway-mcp/passkeys.json    env only; the enrolled passkeys (public keys only, nothing secret)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { ownerKeyConfigured, ownerPublicKeyB64, signAsOwner, verifyProof } from './owner.js';
import { recordPasskeyEvent, ledgerPasskeys } from './policy.js';
import { withFileLock } from './lockfile.js';
import { verifyRegistration, verifyAssertion, fromB64u, b64u, spkiToKey, ALGS } from './webauthn.js';

const env = process.env;
export const passkeysFile = env.LEEWAY_PASSKEYS || path.join(os.homedir(), '.leeway-mcp', 'passkeys.json');
export const enrollFile = `${passkeysFile.replace(/\.json$/i, '')}.enroll.json`;
// open challenges: at most MAX_PER_ID per request (the oldest of THAT request goes first), at most MAX_CHALLENGES in all
// (then no new one is minted: one request's page loads never push out another request's challenge; red team AH-6)
const CHALLENGE_TTL_MS = 5 * 60_000, ENROLL_TTL_MS = 10 * 60_000, MAX_CHALLENGES = 5000, MAX_PER_ID = 8;
const CRED_RE = /^[0-9a-f]{32}$/;
const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;
// revocation copies read from passkeys.json (red team AH-1.5 F6): the owner's own are one per revoked passkey
const MAX_STORE_REVOCATIONS = 500;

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
const same = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string') return false; const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// a field read from passkeys.json or the ledger as text: anything but a string (or a number) reads as '' (String() throws on
// some objects; red team AH-1.5 F1)
const txt = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
/** A revocation record (ledger entry or passkeys.json copy) with each field of the type Leeway writes, else left out. */
function normRevocation(r) {
  const anchor = r.anchor == null ? undefined : isObj(r.anchor) ? { seq: Number.isSafeInteger(r.anchor.seq) ? r.anchor.seq : null, hash: typeof r.anchor.hash === 'string' ? r.anchor.hash : null } : { seq: null, hash: null };
  const proof = r.proof == null ? undefined : isObj(r.proof) && typeof r.proof.via === 'string' && typeof r.proof.sig === 'string' ? { via: r.proof.via, sig: r.proof.sig } : { via: null, sig: null };
  return { cred: r.cred, ...(typeof r.label === 'string' && { label: r.label }), ...(typeof r.reason === 'string' && { reason: r.reason }), ...(typeof r.at === 'string' && { at: r.at }), ...(anchor && { anchor }), ...(proof && { proof }) };
}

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
    // only copies whose cred is a string, each field of the type `passkey revoke` writes (red team AH-1.5 F1)
    // at most MAX_STORE_REVOCATIONS of them (red team AH-1.5 F6); how many more there were is kept off the written store
    const all = Array.isArray(d?.revocations) ? d.revocations.filter((r) => isObj(r) && typeof r.cred === 'string') : [];
    const revocations = all.slice(0, MAX_STORE_REVOCATIONS).map(normRevocation);
    const store = { v: 1, credentials: Array.isArray(d?.credentials) ? d.credentials.filter((e) => e && typeof e === 'object') : [], counters: d?.counters && typeof d.counters === 'object' && !Array.isArray(d.counters) ? d.counters : {}, ...(revocations.length && { revocations }) };
    if (all.length > revocations.length) Object.defineProperty(store, 'revocationsSkipped', { value: all.length - revocations.length, enumerable: false });
    return store;
  } catch { return { v: 1, credentials: [], counters: {} }; }
}
function writeJson(file, d) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const writeStore = (d) => writeJson(passkeysFile, d);
/**
 * Every read-modify-write of passkeys.json (red team AH-1.5 F3): under its own lock file, reading the store again inside
 * it, so a write never puts back a credential or drops a revocation copy that another writer changed in between. `fn`
 * changes the store it is given (returning false writes nothing). With `keepCopies`, an owner-signed ledger revocation
 * whose copy is missing from passkeys.json gets its copy back (signed by the owner: it can only revoke more).
 * Never called under the ledger lock (and the ledger lock is never taken under this one, except to read).
 */
function updateStore(fn, { keepCopies = true, waitMs = null } = {}) {
  fs.mkdirSync(path.dirname(passkeysFile), { recursive: true, mode: 0o700 });
  return withFileLock(() => {
    const d = readStore();
    if (fn(d) === false) return false;
    if (keepCopies) keepSignedCopies(d);
    writeStore(d);
    return true;
  }, `${passkeysFile}.lock`, { waitMs });
}
function keepSignedCopies(d) {
  if (!ownerKeyConfigured()) return;
  let led = null;
  try { led = ledgerPasskeys(); } catch { return; }
  if (!led) return;
  const have = new Set((d.revocations ?? []).map((x) => x.proof?.sig).filter((x) => typeof x === 'string'));
  const { records } = revocationState(led, { credentials: [], counters: {} });
  const signed = new Set();
  led.revocations.forEach((r, i) => {
    if (records[i]?.status !== 'signed' || records[i].source !== 'ledger') return;
    signed.add(`${r.cred}\0${r.proof.sig}`);
    if (have.has(r.proof.sig)) return;
    have.add(r.proof.sig);
    d.revocations = [...(d.revocations ?? []), { cred: r.cred, label: r.label ?? '', reason: r.reason ?? null, at: r.at, anchor: r.anchor, proof: r.proof }];
  });
  // the copies of owner-signed ledger revocations go first, so other records cannot push them past the ones that are read
  // (MAX_STORE_REVOCATIONS; re-check NF-5)
  if (d.revocations?.length) {
    const mine = (x) => typeof x?.proof?.sig === 'string' && signed.has(`${x.cred}\0${x.proof.sig}`);
    d.revocations = [...d.revocations.filter(mine), ...d.revocations.filter((x) => !mine(x))];
  }
}

/** What the owner key signs when a passkey is enrolled (owner key configured). */
export const enrollPayload = (e) => ({ t: 'leeway-passkey', v: 2, cred: e.cred, credId: e.credId, publicKey: e.publicKey, alg: e.alg, rpId: e.rpId, origin: e.origin, label: e.label, createdAt: e.createdAt, signCount: e.signCount ?? 0, be: !!e.be, bs: !!e.bs });

/**
 * What the owner key signs when a passkey is revoked (owner key configured, since 1.5.0, red team N-1): the credential id
 * hash, its label ('' when only the ledger knows it), the reason (or null), the time of the ledger entry, and `anchor`, the
 * ledger head the revocation follows ({ seq, hash } of the entry before it). Built from the ledger entry (or the copy in
 * passkeys.json) to check it, so moving the signature onto another credential breaks it.
 */
export const revokePayload = (r) => ({ t: 'leeway-passkey-revoke', v: 1, cred: r.cred, label: r.label ?? '', reason: r.reason ?? null, at: r.at, anchor: { seq: r.anchor?.seq ?? null, hash: r.anchor?.hash ?? null } });

// credentials this process has seen revoked (a counted revocation): never usable again while it runs, whatever the files
// say later (as policy.js keeps revoked grants, ended sessions and disabled agents)
const revokedSeen = new Set();
// signature verdicts (red team AH-1.5 F6). A ledger entry's verdict is kept by its seq (bounded by the ledger, never cleared
// as a whole, so many records cannot evict the ones a page needs: re-check NF-4), with the owner key and the entry's hash it
// holds for; a passkeys.json copy's by its payload and signature, least recently used first out (at most
// MAX_STORE_REVOCATIONS copies are read per call, far fewer than the cache holds)
const ledgerVerdicts = new Map(), copyVerdicts = new Map();
let ledgerVerdictsPub = null;
const COPY_VERDICTS_MAX = 20_000;
const verdictBySeq = (map, seq, k, compute) => {
  const hit = map.get(seq);
  if (hit && hit.k === k) return hit.v;
  const v = compute();
  map.set(seq, { k, v });
  return v;
};
const verdictLru = (map, k, compute, max) => {
  let v = map.get(k);
  if (v !== undefined) { map.delete(k); map.set(k, v); return v; }
  v = compute();
  map.set(k, v);
  if (map.size > max) map.delete(map.keys().next().value);
  return v;
};
/**
 * Which passkey revocations count (red team N-1). `led` is ledgerPasskeys(). Returns { revoked: Set(cred), records } where
 * records lists every revocation found, for doctor and `passkey list`: { cred, label, at, seq, source ('ledger' | 'store'),
 * status, counts, anchored, inLedger }. Status:
 *   signed     an owner signature (owner key loaded) over revokePayload of this record: counts
 *   unsigned   a ledger entry without a signature: counts (preview builds before 1.5.0, and any build revoking without an
 *              owner key, wrote these; revoking more is safe). With an owner key loaded it is shown as a warning, because
 *              something other than `passkey revoke` may have written it
 *   invalid    a signature that does not verify with the loaded owner key (forged, moved onto another credential, or by
 *              another key): counts for nothing, shown as a warning
 *   unchecked  a signature but no owner key loaded to check it: counts (revoking more is safe)
 * A signed copy in passkeys.json counts as well, so dropping the ledger entry alone does not bring the passkey back; a copy
 * the ledger does not hold (inLedger false) is shown, as is a signed entry whose anchor is not the entry before it
 * (anchored false: the ledger was rewritten around it, or it was copied from another ledger). No record ever un-revokes.
 */
export function revocationState(led, store = readStore(), { only = null } = {}) {
  const keyed = ownerKeyConfigured();
  const records = [], unreadable = new Set();
  // each signature is verified once per owner key (red team AH-1.5 F6): a ledger entry by its seq and hash (they fix its
  // content), a passkeys.json copy (or a record without a hash) by the payload and signature themselves
  const pub = keyed ? ownerPublicKeyB64() : '';
  const statusOf = (r, at = null) => {
    if (r.proof == null) return 'unsigned';
    if (!keyed) return 'unchecked';
    const verify = () => (r.proof?.via === 'owner' && typeof r.cred === 'string' && verifyProof(revokePayload(r), r.proof) ? 'signed' : 'invalid');
    // ledger verdicts hold for one owner key: another key starts them over (the entry's own hash string is the key, no copy)
    if (at) { if (ledgerVerdictsPub !== pub) { ledgerVerdicts.clear(); ledgerVerdictsPub = pub; } return verdictBySeq(ledgerVerdicts, at.seq, at.hash, verify); }
    return verdictLru(copyVerdicts, `${pub}\0${r.proof.via}\0${r.proof.sig}\0${canonical(revokePayload(r))}`, verify, COPY_VERDICTS_MAX);
  };
  // total (red team AH-1.5 F1): a record that cannot be read is listed as invalid (it revokes nothing) with `unreadable`;
  // when its cred is a credential id hash it still keeps that credential from being enrolled again (revokedAny)
  const add = (raw, source, build) => {
    try { records.push(build(normRevocation(raw))); } catch {
      const cred = typeof raw?.cred === 'string' && CRED_RE.test(raw.cred) ? raw.cred : '';
      if (cred) unreadable.add(cred);
      records.push({ cred, label: '', at: null, seq: source === 'ledger' && Number.isSafeInteger(raw?.seq) ? raw.seq : null, source, status: 'invalid', counts: false, anchored: null, inLedger: source === 'ledger', unreadable: true });
    }
  };
  const ledgerRevs = Array.isArray(led?.revocations) ? led.revocations : [];
  // signed ledger entries by credential and signature: a passkeys.json copy is "in the ledger" when one matches (a Set, F6)
  const ledgerSigs = new Set();
  for (const x of ledgerRevs) if (typeof x?.cred === 'string' && typeof x.proof?.sig === 'string') ledgerSigs.add(`${x.cred}\0${x.proof.sig}`);
  // `only` (the checks on the approval path, red team AH-1.5 F6): just the records of these credentials, and none after one
  // already counts for that credential (records of other credentials cannot change what can approve; doctor and `passkey
  // list` read every record). Records without a signature go first: they count without a signature check
  const done = new Set();
  const skip = (raw) => only && (typeof raw?.cred !== 'string' || !only.has(raw.cred) || done.has(raw.cred));
  const order = only ? [...ledgerRevs.filter((x) => x?.proof == null), ...ledgerRevs.filter((x) => x?.proof != null)] : ledgerRevs;
  for (const raw of order) {
    if (skip(raw)) continue;
    add(raw, 'ledger', (r) => {
      const status = statusOf(r, Number.isSafeInteger(raw.seq) && typeof raw.hash === 'string' ? raw : null);
      if (only && status !== 'invalid') done.add(r.cred);
      return { cred: r.cred, label: r.label ?? '', at: r.at ?? null, seq: raw.seq, source: 'ledger', status, counts: status !== 'invalid', anchored: status === 'signed' ? r.anchor?.seq === raw.seq - 1 && r.anchor?.hash === raw.prev : null, inLedger: true };
    });
  }
  for (const raw of Array.isArray(store?.revocations) ? store.revocations : []) {
    if (!(typeof raw?.cred === 'string' && CRED_RE.test(raw.cred)) || skip(raw)) continue;
    add(raw, 'store', (r) => {
      // only signed copies are written to passkeys.json: an unsigned one there was not written by `passkey revoke`
      const status = r.proof == null ? 'invalid' : statusOf(r);
      const inLedger = typeof r.proof?.sig === 'string' && ledgerSigs.has(`${r.cred}\0${r.proof.sig}`);
      return { cred: r.cred, label: r.label ?? '', at: r.at ?? null, seq: null, source: 'store', status, counts: status === 'signed' || status === 'unchecked', anchored: null, inLedger };
    });
  }
  // more copies in passkeys.json than are read: listed once, as a record that revokes nothing
  if (store?.revocationsSkipped > 0) records.push({ cred: '', label: '', at: null, seq: null, source: 'store', status: 'invalid', counts: false, anchored: null, inLedger: false, skipped: store.revocationsSkipped });
  for (const x of records) if (x.counts && typeof x.cred === 'string' && CRED_RE.test(x.cred)) revokedSeen.add(x.cred);
  return { revoked: new Set(revokedSeen), records, unreadable };
}
/**
 * ledgerPasskeys() with `revoked`, the credentials whose revocation counts (revocationState), or null (fail closed).
 * Without `full` (the approval path) only the revocations of credentials that passkeys.json lists or the ledger enrolled
 * are checked (red team AH-1.5 F6), and `revocationRecords` holds only those; `full` checks and lists every record.
 */
function passkeyLedger(store = readStore(), { full = false } = {}) {
  // the approval path asks the ledger only for the revocation records of these credentials and the ones it enrolled
  const stored = store.credentials.map((x) => x.cred).filter((c) => typeof c === 'string');
  const led = ledgerPasskeys(full ? {} : { only: new Set(stored) });
  if (!led) return null;
  const only = full ? null : new Set([...stored, ...led.enrolled.keys()]);
  const rs = revocationState(led, store, { only });
  return { ...led, revoked: rs.revoked, revokedAny: rs.unreadable.size ? new Set([...led.revokedAny, ...rs.unreadable]) : led.revokedAny, revocationRecords: rs.records };
}
/**
 * Every passkey revocation with its status (revocationState records) and, per record, what the owner should know (`note`,
 * null when nothing): for `passkey list` and doctor. Null when the ledger fails verification or went backwards.
 */
export function passkeyRevocations() {
  const led = passkeyLedger(readStore(), { full: true });
  if (!led) return null;
  const keyed = ownerKeyConfigured();
  // an unsigned revocation the owner has since signed (passkey revoke --resign) needs no warning any more
  const signedFor = new Set(led.revocationRecords.filter((x) => x.status === 'signed').map((x) => x.cred));
  return led.revocationRecords.map((x) => ({ ...x, note:
    x.skipped ? `passkeys.json holds ${x.skipped} more revocation records than the ${MAX_STORE_REVOCATIONS} that are read: those are ignored`
      : x.unreadable ? `${x.source === 'ledger' ? `ledger entry ${x.seq ?? '?'}` : 'passkeys.json'} holds a passkey revocation that cannot be read: ignored (it revokes nothing)`
      : x.status === 'invalid' ? (x.source === 'ledger' ? `ledger entry ${x.seq} revokes it with an owner signature that does not verify: ignored (it revokes nothing)` : 'passkeys.json holds a revocation whose owner signature does not verify: ignored')
      : x.status === 'unsigned' && keyed && !signedFor.has(x.cred) ? `revoked by an unsigned ledger entry (${x.seq}): honoured, since revoking more is safe; written by \`passkey revoke --unsigned\`, before 1.5.0, or by something else that can write the ledger`
        : x.status === 'signed' && x.source === 'ledger' && !x.anchored ? `its owner-signed revocation (entry ${x.seq}) does not follow the ledger entry it was signed after: the ledger was rewritten around it, or it was copied from another ledger (still revoked)`
          : x.source === 'store' && x.counts && !x.inLedger ? 'passkeys.json holds an owner-signed revocation the ledger does not: the ledger may have been rewritten (still revoked)'
            : null }));
}

/** Why stored passkey `e` cannot approve on this server, or null. `led` is passkeyLedger(), `rp` passkeyRp(). */
function credentialProblem(e, led, rp) {
  if (!isObj(e) || typeof e.credId !== 'string' || typeof e.cred !== 'string' || !CRED_RE.test(e.cred) || typeof e.publicKey !== 'string' || ![ALGS.ES256, ALGS.EdDSA].includes(e.alg)) return 'malformed entry';
  try { if (credHash(fromB64u(e.credId, 'credential id', 1400)) !== e.cred) return 'credential id hash mismatch'; spkiToKey(e.publicKey, e.alg); } catch { return 'malformed entry'; }
  if (!led) return 'the ledger fails verification or went backwards';
  if (led.revoked.has(e.cred)) return 'revoked';
  if (led.enrolled.get(e.cred)?.keyHash !== keyHash(e.publicKey)) return 'not recorded in the ledger (passkey_enrolled)';
  if (ownerKeyConfigured() && !(e.proof?.via === 'owner' && verifyProof(enrollPayload(e), e.proof))) return 'not signed with the owner key';
  if (rp.error) return rp.error;
  if (e.rpId !== rp.rpId || e.origin !== rp.origin) return `enrolled for ${txt(e.origin).slice(0, 80) || '(no origin)'}, the decision page is ${rp.origin}`;
  return null;
}

/**
 * The stored entry of credential `cred` that can approve (the first one), else the first entry with that cred, or
 * undefined. passkeys.json may list a credential more than once (red team AH-1.5 F2): only one entry counts.
 */
function entryFor(store, cred, led, rp) {
  const all = store.credentials.filter((x) => x.cred === cred);
  return all.find((x) => !credentialProblem(x, led, rp)) ?? all[0];
}

/** Every stored passkey with why it cannot approve (null: it can). For the CLI and doctor. */
export function listPasskeys() {
  const led = passkeyLedger(), rp = passkeyRp();
  const store = readStore();
  const usableSeen = new Set();
  const times = new Map();
  for (const e of store.credentials) if (typeof e.cred === 'string') times.set(e.cred, (times.get(e.cred) ?? 0) + 1);
  return store.credentials.map((e) => {
    // backup state seen on the latest approval against the one at enrollment (red team N-2): shown, not refused
    const last = led?.flags.get(txt(e.cred));
    const flagsChanged = last && e.be && last.bs !== !!e.bs ? (last.bs ? 'now backed up (synced to a cloud account) since enrollment' : 'no longer backed up since enrollment') : null;
    let problem = credentialProblem(e, led, rp);
    // a second usable entry of the same credential (red team AH-1.5 F2): listed, and only the first one counts
    const n = times.get(txt(e.cred)) ?? 1;
    if (!problem && usableSeen.has(e.cred)) problem = `duplicate entry: passkeys.json lists this passkey ${n} times (only one counts)`;
    if (!problem) usableSeen.add(e.cred);
    return { cred: txt(e.cred), label: txt(e.label), alg: e.alg === ALGS.ES256 ? 'ES256' : e.alg === ALGS.EdDSA ? 'EdDSA' : txt(e.alg) || '?', createdAt: typeof e.createdAt === 'string' ? e.createdAt : null, origin: typeof e.origin === 'string' ? e.origin : null, synced: e.be ? (e.bs ? 'synced' : 'sync-capable') : 'device-bound', flagsChanged, problem, ...(n > 1 && { duplicate: n }) };
  });
}
/** The passkeys that can approve right now (preview on), or []. */
export function activeCredentials(rp = passkeyRp()) {
  if (!passkeyPreview() || rp.error) return [];
  const led = passkeyLedger();
  // one entry per credential, also when passkeys.json lists one twice (red team AH-1.5 F2)
  const seen = new Set();
  return readStore().credentials.filter((e) => !credentialProblem(e, led, rp) && !seen.has(e.cred) && seen.add(e.cred));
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
  const store = readStore();
  let led = null;
  try { led = passkeyLedger(store); } catch (err) { return fail(`Passkey state cannot be read (${String(err?.message ?? 'error').slice(0, 120)}): nothing was decided.`); }
  if (!led) return fail('The ledger fails verification or went backwards: passkeys approve nothing until the owner checks it.');
  const e = entryFor(store, cred, led, rp);
  if (!e) return fail(led.revoked.has(cred) ? 'This passkey was revoked.' : 'This passkey is not enrolled on this server.');
  const why = credentialProblem(e, led, rp);
  if (why) return fail(`This passkey cannot approve: ${why}.`);
  const stored = counterFloor(cred, e, led, store);
  let r;
  try {
    r = verifyAssertion({ authenticatorData: ad, clientDataJSON: cdj, signature: sig, challenge: approvalChallenge(payloadFor(ch.useBy), ch.c, ch.exp, nonce), rpId: rp.rpId, origin: rp.origin, publicKey: e.publicKey, alg: e.alg, storedSignCount: stored });
  } catch (err) { return fail(`The passkey did not approve: ${err.message}.`); }
  // backup eligibility is fixed for a credential's life: a change means another credential behind the same id (N-2)
  if (r.be !== !!e.be) return fail(`The passkey did not approve: its backup eligibility changed since enrollment (${e.be ? 'was' : 'was not'} sync-capable).`);
  return { ok: true, signer: { via: 'passkey', useBy: ch.useBy, signCount: r.signCount, be: r.be, bs: r.bs, proof: { via: 'passkey', v: 1, cred, ad: b64u(ad), cdj: b64u(cdj), sig: b64u(sig), c: ch.c, exp: ch.exp, n: nonce } } };
}

const n0 = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
/** The approval_decided.passkey fields that record the assertion itself (red team AH-1.5 F5), from a passkey proof. */
export function assertionFields(proof) {
  try { return { ad: proof.ad, sig: proof.sig, cdjHash: sha256(fromB64u(proof.cdj, 'client data', 2800)).toString('hex') }; } catch { return {}; }
}
// verdicts of ledger counters checked against a passkey's key, by ledger entry (seq and hash) and key: each is verified once,
// kept by seq like ledgerVerdicts (bounded by the ledger, never cleared as a whole: re-check NF-4)
const counterVerdicts = new Map();
/** True when ledger counter record `x` (counterLog) carries an assertion whose signature verifies with passkey `e`'s key. */
function counterProven(x, e) {
  return verdictBySeq(counterVerdicts, x.seq, `${x.hash}:${e.cred}:${keyHash(e.publicKey)}:${e.alg}`, () => counterSigned(x, e));
}
function counterSigned(x, e) {
  let v = false;
  try {
    const ad = fromB64u(x.ad, 'authenticator data', 2048), sig = fromB64u(x.sig, 'signature', 200);
    // the counter the entry records is the one in the signed authenticator data, for this passkey's RP ID
    if (ad.length >= 37 && ad.readUInt32BE(33) === x.signCount && /^[0-9a-f]{64}$/.test(x.cdjHash) && typeof e.rpId === 'string' && ad.subarray(0, 32).equals(sha256(Buffer.from(e.rpId)))) {
      const data = Buffer.concat([ad, Buffer.from(x.cdjHash, 'hex')]);
      const key = spkiToKey(e.publicKey, e.alg);
      v = e.alg === ALGS.ES256 ? crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, sig) : crypto.verify(null, data, key, sig);
    }
  } catch { v = false; }
  return v;
}
/**
 * The signature counter floor of passkey `cred` (stored entry `e`): the highest of the registration's counter (red team
 * AH-4, in passkeys.json and in passkey_enrolled) and the counters approvals recorded in the ledger. With `beforeSeq` (an
 * approval being used: red team NEW-3) only the ledger approvals recorded before that entry count, and not the store's
 * counter, which already holds this approval's own; without it (a new decision) everything does, the store's too.
 * A ledger counter counts only when its entry proves it (red team AH-1.5 F5): it records the assertion, and that signature
 * verifies with this passkey's key over authenticator data holding that counter. An entry without the assertion (written
 * before 1.5.0) counts only if it comes before the first entry that records one (`proofSince`): after that point a 1.5.0
 * server always records it, so such an entry was not written by this server and could raise the floor out of reach.
 * And it counts only for a passkey enrolled before 1.5.0: one whose passkey_enrolled entry is written in the 1.5.0 format
 * (`v: 2`) or comes after the first entry that records an assertion approves only with its assertion recorded (re-check
 * NF-1: an old-format entry appended for it would otherwise lock it out).
 */
function legacyEnrollment(enr, led) {
  if (!enr) return true;
  if (enr.v >= 2) return false;
  return !(led.proofSince != null && enr.seq > led.proofSince);
}
function counterFloor(cred, e, led, store, beforeSeq = null) {
  const base = Math.max(n0(e.signCount), n0(led.enrolled.get(cred)?.signCount), beforeSeq == null ? n0(store.counters[cred]) : 0);
  const legacyUntil = legacyEnrollment(led.enrolled.get(cred), led) ? led.proofSince ?? Infinity : -Infinity;
  // highest first: the first one that counts is the floor (most entries are never verified)
  const cands = (led.counterLog.get(cred) ?? []).filter((x) => (beforeSeq == null || x.seq < beforeSeq) && n0(x.signCount) > base).sort((a, b) => n0(b.signCount) - n0(a.signCount));
  for (const x of cands) if (typeof x.sig === 'string' ? counterProven(x, e) : x.seq < legacyUntil) return n0(x.signCount);
  return base;
}

/**
 * True when `proof` is a passkey assertion over this approval decision payload, from a passkey that can approve now.
 * Used when the decision is written and again when the approval is used (approvals.js). False with the preview off.
 * The signature counter must be above the floor (counterFloor). With `atUse` (the approval is being used or shown, after
 * its decision was recorded; red team NEW-3) the proof must also match the ledger's record of that decision, the first
 * approval_decided of this approval id: an approval by this passkey, with the counter recorded there, the counter floor
 * as it stood before that entry and, when the entry records the challenge nonce the server issued (`passkey.n`, since
 * 1.5.0), that nonce. Entries written before 1.5.0 have no nonce and are checked as before on that point.
 */
export function verifyPasskeyProof(payload, proof, { atUse = false } = {}) {
  if (!passkeyPreview() || !proof || proof.via !== 'passkey' || proof.v !== 1 || payload?.t !== 'leeway-approval' || payload?.decision !== 'approve') return false;
  try {
    if (!CRED_RE.test(String(proof.cred)) || typeof proof.c !== 'string' || typeof proof.n !== 'string' || !Number.isSafeInteger(proof.exp)) return false;
    // a new decision carries a nonce this server minted (18 random bytes, base64url), so its ledger entry can record it
    if (!atUse && !/^[A-Za-z0-9_-]{24}$/.test(proof.n)) return false;
    if (!(proof.exp <= Date.parse(payload.useBy))) return false;
    const rp = passkeyRp();
    const store = readStore();
    const led = passkeyLedger(store);
    const e = entryFor(store, proof.cred, led, rp);
    if (!e || credentialProblem(e, led, rp)) return false;
    let rec = null;
    if (atUse) {
      rec = led.decided.get(String(payload.id));
      if (!rec || rec.decision !== 'approve' || !rec.passkey || rec.passkey.cred !== proof.cred) return false;
      if (rec.passkey.n != null && !(typeof rec.passkey.n === 'string' && same(rec.passkey.n, proof.n))) return false;
      // once the ledger holds a passkey approval that records its nonce, every later one must record it too (red team
      // AH-1.5 F4): an entry without one there was not written by a 1.5.0 server
      if (rec.passkey.n == null && led.nonceSince != null && rec.seq > led.nonceSince) return false;
      // the entry records the assertion it approved with (since 1.5.0, red team AH-1.5 F5): it must be this one; and once
      // the ledger holds such an entry, a later one without it was not written by a 1.5.0 server
      const pk = rec.passkey;
      if (typeof pk.sig === 'string' || typeof pk.ad === 'string' || typeof pk.cdjHash === 'string') {
        const f = assertionFields(proof);
        if (!(same(pk.sig, f.sig) && same(pk.ad, f.ad) && same(pk.cdjHash, f.cdjHash))) return false;
      } else if (led.proofSince != null && rec.seq > led.proofSince) return false;
    }
    const floor = counterFloor(proof.cred, e, led, store, rec ? rec.seq : null);
    const r = verifyAssertion({ authenticatorData: fromB64u(proof.ad, 'authenticator data', 2048), clientDataJSON: fromB64u(proof.cdj, 'client data', 2800), signature: fromB64u(proof.sig, 'signature', 200), challenge: approvalChallenge(payload, proof.c, proof.exp, proof.n), rpId: rp.rpId, origin: rp.origin, publicKey: e.publicKey, alg: e.alg, storedSignCount: floor });
    if (rec && r.signCount !== rec.passkey.signCount) return false;
    return true;
  } catch { return false; }
}

/**
 * After an approval: remembers the highest counter seen (the ledger's approval_decided entry is the durable copy). It only
 * raises that counter, on the store read under the lock (red team AH-1.5 F3): it never writes back anything else. Best
 * effort with a short wait for the lock (red team AH-1.5 re-check NF-2): if another writer holds passkeys.json, the
 * counter is not noted here and the ledger's copy stands. Called after the approvals lock is released (approvals.js).
 */
export const NOTE_USE_WAIT_MS = 250;
export function notePasskeyUse(cred, signCount) {
  try {
    updateStore((d) => {
      if (!(signCount > (Number(d.counters[cred]) || 0))) return false;
      d.counters[cred] = signCount;
      return true;
    }, { keepCopies: false, waitMs: NOTE_USE_WAIT_MS });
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
  const led = passkeyLedger(readStore(), { full: true });
  if (!led) throw new Error('the ledger fails verification or went backwards: nothing was enrolled');
  // any revocation entry, counted or not, keeps a credential from being enrolled again (refusing more is safe)
  if (led.revoked.has(e.cred) || led.revokedAny.has(e.cred)) throw new Error('this passkey was revoked before: create a new one');
  const store = readStore();
  if (store.credentials.some((x) => x.cred === e.cred) || led.enrolled.has(e.cred)) throw new Error('this passkey is already enrolled');
  if (ownerKeyConfigured()) e.proof = { via: 'owner', sig: signAsOwner(signer, enrollPayload(e)) };
  recordPasskeyEvent('passkey_enrolled', { cred: e.cred, keyHash: keyHash(e.publicKey), alg: e.alg, label: e.label, be: e.be, bs: e.bs, signCount: e.signCount }, now);
  updateStore((d) => { if (!d.credentials.some((x) => x.cred === e.cred)) d.credentials.push(e); });
  try { fs.rmSync(enrollFile, { force: true }); } catch { /* best effort */ }
  return e;
}

/**
 * Revokes a passkey (owner CLI, TTY): by its id (the credential id hash, or a unique prefix of 6+ characters) or its
 * label. Records passkey_revoked in the ledger first, then removes it from passkeys.json. With an owner key (since 1.5.0,
 * red team N-1) it needs the owner passphrase (`signer`, the unlocked owner key): the entry carries the owner's signature
 * over revokePayload (the credential id hash, label, reason, time and the ledger head it follows), and a copy of the signed
 * revocation stays in passkeys.json. Without an owner key the entry is unsigned, as before.
 * `unsigned` (CLI --unsigned, an emergency without the passphrase): with an owner key, writes an unsigned entry anyway. It
 * counts like any unsigned revocation, and doctor asks the owner to sign it later. `resign` (CLI --resign): adds the
 * owner-signed record for a passkey that is already revoked by an unsigned entry (it needs `signer`). A passkey revoked
 * only by unsigned or invalid entries can be revoked again with the owner key (the signed revocation is the one that
 * stands); such a passkey may be named by a 6+ character prefix of its id, also once it left passkeys.json.
 * Returns { cred, label, signed }.
 */
/**
 * The label a revocation of `cred` records and signs (red team AH-1.5 F7): from the owner's own records only, never from
 * an entry anyone could have written: the passkeys.json entry signed with the owner key at enrollment (any entry, with no
 * owner key), else the ledger's passkey_enrolled, else the latest owner-signed or unsigned ledger revocation of it; else ''.
 */
function ownLabel(cred, store, led) {
  const keyed = ownerKeyConfigured();
  const own = store.credentials.find((x) => x.cred === cred && typeof x.label === 'string' && x.label && (!keyed || (x.proof?.via === 'owner' && verifyProof(enrollPayload(x), x.proof))));
  if (own) return own.label;
  const en = led?.enrolled.get(cred)?.label;
  if (typeof en === 'string' && en) return en;
  return (led?.revocationRecords ?? []).filter((x) => x.cred === cred && x.label && (x.status === 'signed' || (x.status === 'unsigned' && x.source === 'ledger'))).at(-1)?.label ?? '';
}

export function revokePasskey(ref, { reason = null, signer = null, unsigned = false, resign = false, now = Date.now() } = {}) {
  const r = String(ref ?? '').trim();
  if (!r) throw new Error('usage: leeway-mcp passkey revoke <id or label> [--unsigned] | passkey revoke --resign <id>');
  const keyed = ownerKeyConfigured();
  if (unsigned && resign) throw new Error('--unsigned and --resign exclude each other');
  if (resign && !keyed) throw new Error('--resign signs a revocation with the owner key: no owner key is configured');
  const sig = keyed && !unsigned;
  if (sig && (!signer || typeof signer !== 'object')) throw new Error('an owner key is configured: revoking a passkey needs the owner passphrase (it signs the revocation); in an emergency without it, `passkey revoke <id> --unsigned` records an unsigned revocation you can sign later with --resign');
  const store = readStore();
  const led = passkeyLedger(store, { full: true });
  const lc = r.toLowerCase();
  const stored = [...new Set(store.credentials.map((x) => x.cred).filter((c) => typeof c === 'string' && CRED_RE.test(c)))];
  // red team AH-1.5 F2: a full id is taken as it is when passkeys.json or the ledger knows it, and matches are counted by
  // credential, not by entry (a passkey listed twice in passkeys.json is still one passkey)
  let ids = [];
  if (CRED_RE.test(lc) && (stored.includes(lc) || led?.enrolled.has(lc) || led?.revokedAny.has(lc))) ids = [lc];
  if (!ids.length && r.length >= 6) ids = stored.filter((c) => c.startsWith(lc));
  if (!ids.length) ids = [...new Set(store.credentials.filter((x) => x.label === r && typeof x.cred === 'string' && CRED_RE.test(x.cred)).map((x) => x.cred))];
  // a passkey known only to the ledger (passkeys.json lost or replaced, or already removed by a revocation): by a unique
  // 6+ character prefix of a revoked one (to sign a revocation recorded without the passphrase)
  if (!ids.length && r.length >= 6 && led) ids = [...led.revokedAny].filter((c) => CRED_RE.test(c) && c.startsWith(lc));
  if (!ids.length) throw new Error(`no passkey matches ${r}`);
  if (ids.length > 1) throw new Error(`${ids.length} passkeys match ${r}: use more of the id (doctor and \`passkey list\` print the full id)`);
  const e = { cred: ids[0], label: ownLabel(ids[0], store, led) };
  if (resign && !led?.revoked.has(e.cred)) throw new Error(`passkey ${e.cred} is not revoked: revoke it with \`passkey revoke ${e.cred}\``);
  // with an owner key only an owner-signed revocation makes a second one pointless: an unsigned or forged entry someone
  // else wrote must not stop the owner from recording their own. An unsigned revocation on top of any counted one adds nothing
  const done = sig ? led?.revocationRecords.some((x) => x.cred === e.cred && x.status === 'signed') : led?.revoked.has(e.cred);
  if (done) throw new Error(`passkey ${e.cred} is already revoked${sig ? ' with an owner signature' : ''}`);
  const label = e.label;
  const sign = sig ? (body) => ({ via: 'owner', sig: signAsOwner(signer, revokePayload(body)) }) : null;
  const entry = recordPasskeyEvent('passkey_revoked', { cred: e.cred, label, reason, ...(sign && { sign }) }, now);
  if (entry?.proof) revokedSeen.add(entry.cred);
  // the ledger entry is the revocation: from here on it is in force whatever happens to passkeys.json. When that file cannot
  // be changed now (its lock is held, or the write fails), say so instead of failing a revocation that was recorded
  // (re-check NF-3): the owner-signed copy is added by the next write (keepSignedCopies)
  let storePending = null;
  try {
    updateStore((d) => {
      d.credentials = d.credentials.filter((x) => x.cred !== e.cred);
      delete d.counters[e.cred];
      if (entry?.proof && !(d.revocations ?? []).some((x) => x.proof?.sig === entry.proof.sig)) d.revocations = [...(d.revocations ?? []), { cred: entry.cred, label: entry.label ?? '', reason: entry.reason ?? null, at: entry.at, anchor: entry.anchor, proof: entry.proof }];
    });
  } catch (err) { storePending = String(err?.message ?? err); }
  return { cred: e.cred, label, signed: Boolean(entry?.proof), ...(storePending && { storePending }) };
}
