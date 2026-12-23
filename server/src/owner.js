// Owner approval key: proves that an approval or a spend grant really came from the owner, not from
// any process that can run the CLI or write files as the server's OS user (a coding agent with a shell).
// The proof is the passphrase, which only the owner knows. Whoever creates the key first is the owner: run
// `owner-key init` yourself before an agent gets a shell on the machine, and pin the key (LEEWAY_OWNER_PUBKEY).
//
//   leeway-mcp owner-key init     creates an Ed25519 key pair. The private key is encrypted with the
//                                 owner's passphrase (scrypt + AES-256-GCM); the passphrase is read from a
//                                 terminal prompt, never from arguments or the environment (a usability guard
//                                 against scripts and logs; a pseudo-terminal passes it, see promptPassphrase).
//
// With an owner key configured, the server accepts an approval or a grant only if it carries a valid
// signature: the owner's Ed25519 signature (CLI on a terminal), or the Telegram attestation written by
// the server when the configured owner chat pressed the button. Signatures are checked when an approval
// is used and when a grant is matched or claimed, so editing approvals.json or grants.json does nothing.
// The public key is read once, when the server starts (LEEWAY_OWNER_PUBKEY wins over the key file).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { configErrors } from './config.js';
import { probationSignatureProblem, onProbation, probationBinds, PROBATION_WHY } from './probation.js';

const env = process.env;
export const ownerKeyFile = env.LEEWAY_OWNER_KEY_FILE || path.join(os.homedir(), '.leeway-mcp', 'owner-key.json');
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// Canonical JSON (sorted keys, no whitespace): what is signed.
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));

// An Ed25519 SPKI public key in base64, or null. Strict: canonical base64 of a DER that parses as an Ed25519 key.
function parsePublic(b64) {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch { return null; }
}
// Fail closed: an owner key that is configured but unusable (a set LEEWAY_OWNER_PUBKEY that is not a valid
// Ed25519 key, an owner key file that exists but cannot be read or parsed) is a configuration error. The server and
// every CLI command refuse to start (doctor names it); it never falls back to "no owner key", which would let
// unsigned approvals count. Only a key file that does not exist means no owner key.
function loadPublic() {
  const pinned = String(env.LEEWAY_OWNER_PUBKEY ?? '').trim();
  if (pinned) {
    const k = parsePublic(pinned);
    if (!k) configErrors.push('LEEWAY_OWNER_PUBKEY is set but is not a valid Ed25519 public key (base64 SPKI, as `leeway-mcp owner-key show` prints it): fix or unset it; the owner key is never ignored');
    return k;
  }
  let text;
  try { text = fs.readFileSync(ownerKeyFile, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    configErrors.push(`owner key file ${ownerKeyFile} exists but cannot be read (${e.code || e.message}): fix its permissions or move it away`);
    return null;
  }
  let k = null;
  try { k = parsePublic(JSON.parse(text)?.publicKey); } catch { /* reported below */ }
  if (!k) configErrors.push(`owner key file ${ownerKeyFile} is corrupt (not JSON with a valid Ed25519 publicKey): restore it from a backup or move it away`);
  return k;
}
let pub = loadPublic(); // pinned at start: a key created or swapped later takes effect only after a restart
// The key this process loaded from its own settings (LEEWAY_OWNER_PUBKEY or the key file), kept apart from `pub`: since
// 1.5.2 the key Leeway trusts is the one anchored in the owner state (ownerstate.js), and a key that differs from it (a
// swapped key file, a new pin in the client config) is held until the anchored key or the Telegram owner chat confirms it.
const configuredPub = pub;
let trustedFrom = null; // null: the configured key; else why another key (or none) is trusted (ownerstate.js)
let telegramTrusted = true; // false while the Telegram bot or chat differs from the anchored one (ownerstate.js)
let heldWhy = null; // why owner actions are refused while a change is held (ownerstate.js), or null
let keyRefused = null; // why no owner key counts while an owner key change is held (ownerstate.js), or null

// Owner actions without an owner key (1.3.0, after the "agent is also the owner" field test). Without an owner key there
// is no secret that tells the owner apart from any other process running as the same OS user, so an agent with a shell
// could approve its own requests and grant itself spending room with the CLI. By default that is now refused: approve,
// grant, session start, intent approve and the other actions that widen what the agent may spend need an owner key, and
// at use time an approval, grant, session or intent mandate counts only with a valid owner signature or Telegram
// attestation. The old behaviour is an explicit opt-out, LEEWAY_UNKEYED_OWNER=agent-can-approve, read from the
// environment only (a config file cannot set it) and pinned at start. It is NOT a boundary against the agent either:
// an agent that can edit the MCP client config and restart the server can set it. It exists for throwaway demos and for
// setups that accept the risk; every start, every unkeyed owner action and `doctor` say so. The real boundaries are the
// owner passphrase (which the agent does not know) and OS-user or container isolation (docs/ISOLATION.md).
export const UNKEYED_ENV = 'LEEWAY_UNKEYED_OWNER';
export const UNKEYED_VALUE = 'agent-can-approve';
const unkeyedRaw = String(env[UNKEYED_ENV] ?? '').trim();
if (unkeyedRaw && unkeyedRaw !== UNKEYED_VALUE) configErrors.push(`${UNKEYED_ENV}="${unkeyedRaw.slice(0, 40)}" is invalid: the only accepted value is ${UNKEYED_VALUE} (it lets anything running as this OS user, including the agent, approve and grant without an owner key); unset it and run \`leeway-mcp owner-key init\` instead`);
const unkeyedOptOutConfigured = unkeyedRaw === UNKEYED_VALUE;
let unkeyedOptOut = unkeyedOptOutConfigured;
/** The one-line instruction every refused owner action prints. */
export const OWNER_KEY_HINT = 'run `leeway-mcp owner-key init` in your own terminal first (or run the agent in the Docker-isolated mode, docs/ISOLATION.md)';
/** What doctor and the startup log say when there is no owner key. */
export const NO_OWNER_KEY_WARNING = 'no owner key: anything running as your OS user, including the agent, can approve and grant';
/** True when there is no owner key and the owner opted out (LEEWAY_UNKEYED_OWNER=agent-can-approve): the pre-1.3.0 behaviour. */
export const unkeyedOwnerActions = () => !pub && unkeyedOptOut;
/** True when the opt-out variable is set, with or without an owner key (with one it changes nothing). */
export const unkeyedOptOutSet = () => unkeyedOptOutConfigured;
/** True when the opt-out is set but not honoured: it appeared after Leeway anchored an owner state without it (ownerstate.js). */
export const unkeyedOptOutHeld = () => unkeyedOptOutConfigured && !unkeyedOptOut;
/**
 * True when an owner action needs proof: an owner signature (owner key), or a Telegram attestation. That is the case
 * with an owner key, and without one unless the owner opted out.
 */
export const ownerProofRequired = () => Boolean(pub) || !unkeyedOptOut;
/**
 * Refuses an owner action that would need an owner key nobody configured. `what` names it ("grant", "approve").
 * With an owner key, or with the opt-out, it returns (the caller then asks for the passphrase, or warns).
 */
export function requireOwnerKey(what) {
  if (keyRefused) throw new Error(`${what} refused: ${keyRefused}`);
  if (heldWhy && !pub && !unkeyedOptOut) throw new Error(`${what} refused: ${heldWhy}`);
  if (!pub && !unkeyedOptOut) throw new Error(`${what} refused: no owner key. ${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}.`);
}
/** What to do when an owner key file exists on disk but this process started without one (it was created later). */
export const RESTART_FOR_OWNER_KEY = 'restart your MCP client so the server loads the new owner key';
/**
 * True when this process loaded no owner key (no LEEWAY_OWNER_PUBKEY, no key file at start) but the key file exists now:
 * the owner ran `owner-key init` after the server started. The key is still not trusted until a restart (it is pinned at
 * start); this only changes what the server tells the owner to do.
 */
export function ownerKeyFileWaiting() {
  if (pub || String(env.LEEWAY_OWNER_PUBKEY ?? '').trim()) return false;
  try { return fs.statSync(ownerKeyFile).isFile(); } catch { return false; }
}
/** Why a grant or session made before 1.3.0 (or by a process without an owner key) counts for nothing. */
export const UNSIGNED_NO_KEY = 'made without an owner key: since 1.3.0 these count for nothing; run `leeway-mcp owner-key init` in your own terminal, restart your MCP client, and start it again';
/**
 * Why an unsigned grant or session counts for nothing, when no owner key is loaded and proof is required; null otherwise
 * (an owner key is loaded: the caller says "no valid owner signature"; the opt-out; a Telegram proof that failed).
 * `proof` is the record's stored proof.
 */
export function unsignedNoKeyWhy(proof) {
  if (pub && proof?.via === 'telegram' && probationBinds(proof)) return `decided in a Telegram owner chat paired after the owner key appeared, which counts like the key itself while ${PROBATION_WHY.replace(/^the owner key is/, 'it is')}: only up to the per-transaction limit for a grant or session, not at all for an intent mandate`;
  if (pub && proof?.via === 'owner' && onProbation()) return `signed with the owner key, which counts only up to the per-transaction limit for a grant or session (and not at all for an intent mandate) while ${PROBATION_WHY.replace(/^the owner key is/, 'it is')}; or its signature does not verify`;
  if (pub || unkeyedOptOut || proof?.via === 'telegram') return null;
  if (ownerKeyFileWaiting()) return proof?.via === 'owner' ? `signed with an owner key this server has not loaded: ${RESTART_FOR_OWNER_KEY}` : `made without an owner key: since 1.3.0 these count for nothing; ${RESTART_FOR_OWNER_KEY}, and start it again`;
  return UNSIGNED_NO_KEY;
}

/** The line an owner action prints when it runs unkeyed because of the opt-out. */
export const unkeyedActionWarning = (what) => `WARNING: ${what} without an owner key (${UNKEYED_ENV}=${UNKEYED_VALUE}): ${NO_OWNER_KEY_WARNING}. Leeway cannot tell this command from one the agent ran.`;

/** SHA-256 of the SPKI DER of a base64 public key, as colon-separated hex: compare it out of band. */
export const ownerKeyFingerprint = (b64) => crypto.createHash('sha256').update(Buffer.from(String(b64).trim(), 'base64')).digest('hex').toUpperCase().match(/../g).join(':');
/** Where the pinned key came from: the environment pin or the key file path. */
export const ownerKeySource = () => (trustedFrom ?? (env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY (environment)' : ownerKeyFile));
/** Base64 SPKI of the key this process loaded from its own settings (before the owner state applied), or null. */
export const configuredOwnerKeyB64 = () => (configuredPub ? configuredPub.export({ format: 'der', type: 'spki' }).toString('base64') : null);
/** True when the configured opt-out is set (LEEWAY_UNKEYED_OWNER=agent-can-approve), honoured or not. */
export const unkeyedOptOutConfiguredNow = () => unkeyedOptOutConfigured;
/** Parses a base64 SPKI Ed25519 public key; null when it is not one. */
export const parseOwnerPublicKey = (b64) => parsePublic(b64);
/**
 * The owner state (ownerstate.js) decides which owner key is trusted, whether the opt-out is honoured and whether the
 * Telegram owner chat counts. `key`: base64 SPKI or null; `optOut`: honour LEEWAY_UNKEYED_OWNER (only when it is set);
 * `from`: where the trusted key comes from (shown by doctor and `owner-key show`); `held`: why owner actions are refused
 * while a change waits for confirmation (null when nothing is held); `telegram`: whether Telegram attestations count.
 */
export function setTrustedOwner({ key = null, optOut = false, from = null, held = null, refuseKey = null, telegram = true } = {}) {
  const k = key ? parsePublic(key) : null;
  if (key && !k) throw new Error('the anchored owner key is not a valid Ed25519 public key');
  pub = k;
  unkeyedOptOut = Boolean(optOut) && unkeyedOptOutConfigured;
  trustedFrom = from;
  heldWhy = held;
  keyRefused = refuseKey ? String(refuseKey) : null;
  telegramTrusted = Boolean(telegram);
}
/** Why no owner key counts now (an owner key change is held, or the owner state cannot be verified), or null. */
export const ownerKeyRefusedWhy = () => keyRefused;
let ownerChain = null; // {head, heads}: the owner state chain (ownerstate.js), for the Telegram pinned anchor (tganchor.js)
/** Sets the owner state chain this process applied ({head, heads: [...]}, or null on a custom ledger path / unknown). */
export const setOwnerChain = (c) => { ownerChain = c && typeof c.head === 'string' && Array.isArray(c.heads) ? Object.freeze({ head: c.head, heads: [...c.heads] }) : null; };
/** The owner state chain this process applied, or null. */
export const ownerChainNow = () => ownerChain;
/** False while the Telegram bot or chat differs from the anchored one: its presses and attestations count for nothing. */
export const telegramTrustedNow = () => telegramTrusted;
/** True when decisions must be signed. */
export const ownerKeyConfigured = () => Boolean(pub);
/**
 * A short tag for who can make an owner decision now: `k` + 16 hex of the SHA-256 of the trusted owner key (SPKI DER),
 * `u` (no owner key, the opt-out honoured: anything running as this OS user) or `n` (no owner key, proof required). The
 * ledger head pinned in the Telegram owner chat carries it (tganchor.js): an acknowledgement that accepts that pin counts
 * only under the same tag, so an owner state rewritten together with the ledger cannot vouch for its own acknowledgement.
 */
export const ownerTrustTag = () => (pub ? `k${crypto.createHash('sha256').update(pub.export({ format: 'der', type: 'spki' })).digest('hex').slice(0, 16)}` : unkeyedOptOut ? 'u' : 'n');
/** Base64 SPKI of the pinned owner public key, or null. */
export const ownerPublicKeyB64 = () => (pub ? pub.export({ format: 'der', type: 'spki' }).toString('base64') : null);

/** Creates the owner key file. Refuses to overwrite one. The passphrase must come from a terminal prompt. */
export function initOwnerKey(passphrase, file = ownerKeyFile) {
  if (fs.existsSync(file)) throw new Error(`an owner key already exists: ${file}`);
  if (typeof passphrase !== 'string' || passphrase.length < 10) throw new Error('the passphrase must be at least 10 characters');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const k = crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([cipher.update(privateKey.export({ format: 'der', type: 'pkcs8' })), cipher.final()]);
  const out = {
    v: 1, alg: 'ed25519', publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') },
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2), { mode: 0o600 });
  if (file === ownerKeyFile && !env.LEEWAY_OWNER_PUBKEY && !trustedFrom) pub = loadPublic();
  return { file, publicKey: out.publicKey };
}

/**
 * The `leeway-mcp owner-key init` flow: asks for a new passphrase twice on the terminal and creates the
 * key. Used by the CLI command and by the `init` wizard. `prompt` is injectable for tests.
 */
export async function initOwnerKeyInteractive(prompt = promptPassphrase) {
  if (ownerKeyConfigured()) throw new Error(`an owner key is already configured (${trustedFrom ?? (env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY' : ownerKeyFile)})`);
  const pass = await prompt('New owner passphrase (10+ chars): ');
  if (typeof pass !== 'string' || pass.length < 10) throw new Error('the passphrase must be at least 10 characters');
  if (pass !== await prompt('Repeat it: ')) throw new Error('the passphrases differ');
  return initOwnerKey(pass);
}

// a key file that is gone says so, and how to recover (hands-on review 1.5.2, P2-b: not a raw ENOENT)
function readKeyFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`the owner key file ${file} does not exist${pub ? ` (the owner key Leeway trusts is ${ownerKeyFingerprint(ownerPublicKeyB64()).slice(0, 23)}…, from ${ownerKeySource()})` : ''}. Restore it from your backup (--key-file <file> where the command takes it); if the key or its passphrase is lost, run \`leeway-mcp owner-state reset\` in your own terminal to start over (docs/AGENT_PROOF.md)`);
    throw e;
  }
}
/**
 * Decrypts any key file in the owner key format (team approvals: an approver's own key) without comparing it with the
 * owner key. Throws on a wrong passphrase.
 */
export function unlockKeyFile(passphrase, file) {
  const d = JSON.parse(readKeyFile(file));
  const k = crypto.scryptSync(String(passphrase).normalize('NFKC'), Buffer.from(d.kdf.salt, 'base64'), 32, { N: d.kdf.N, r: d.kdf.r, p: d.kdf.p, maxmem: SCRYPT.maxmem });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(d.cipher.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(d.cipher.tag, 'base64'));
    const der = Buffer.concat([decipher.update(Buffer.from(d.cipher.data, 'base64')), decipher.final()]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } catch { throw new Error('wrong passphrase'); }
}

/** Decrypts the owner private key. Throws on a wrong passphrase. */
export function unlockOwnerKey(passphrase, file = ownerKeyFile) {
  if (keyRefused) throw new Error(`refused: ${keyRefused}`);
  const d = JSON.parse(readKeyFile(file));
  const k = crypto.scryptSync(String(passphrase).normalize('NFKC'), Buffer.from(d.kdf.salt, 'base64'), 32, { N: d.kdf.N, r: d.kdf.r, p: d.kdf.p, maxmem: SCRYPT.maxmem });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(d.cipher.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(d.cipher.tag, 'base64'));
    const der = Buffer.concat([decipher.update(Buffer.from(d.cipher.data, 'base64')), decipher.final()]);
    const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (pub && crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64') !== ownerPublicKeyB64()) throw new Error('this owner key does not match the one the server trusts');
    return key;
  } catch (e) {
    throw new Error(/does not match/.test(e.message) ? e.message : 'wrong passphrase');
  }
}

/** Owner signature over a decision payload. */
export const signAsOwner = (privateKey, payload) => crypto.sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64');

// Telegram attestation: the server writes it when the configured owner chat pressed a button. Its key is
// derived from the bot token, which an agent that can only edit files does not have.
const tgKey = () => (env.LEEWAY_TELEGRAM_BOT_TOKEN && telegramTrusted ? crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(env.LEEWAY_TELEGRAM_BOT_TOKEN).digest() : null);
/** Whether this process can make (and so check) a Telegram owner-chat attestation: it has the bot token and trusts the chat. */
export const telegramCanAttest = () => Boolean(tgKey());
export const attestTelegram = (payload) => { const k = tgKey(); return k ? crypto.createHmac('sha256', k).update(canonical(payload)).digest('base64') : null; };

/** Signs a payload for one decision channel: `signer` is an owner private key, or 'telegram'. */
export function proofFor(signer, payload) {
  if (signer === 'telegram') { const sig = attestTelegram(payload); return sig ? { via: 'telegram', sig } : null; }
  if (signer && typeof signer === 'object') return { via: 'owner', sig: signAsOwner(signer, payload) };
  return null;
}

/** True when `proof` is an owner signature of `payload` by the key `keyB64` (base64 SPKI), whichever key this process uses. */
export function verifyOwnerSigBy(keyB64, payload, proof) {
  if (proof?.via !== 'owner' || typeof proof.sig !== 'string') return false;
  const k = parsePublic(keyB64);
  try { return Boolean(k) && crypto.verify(null, Buffer.from(canonical(payload)), k, Buffer.from(proof.sig, 'base64')); } catch { return false; }
}

/** True when `proof` ({via, sig}) is a valid owner signature or Telegram attestation of `payload`. */
export function verifyProof(payload, proof) {
  if (!proof || typeof proof.sig !== 'string') return false;
  try {
    // 1.9.0 probation (probation.js): an unconfirmed owner key's signature does not count for a large grant or session, or
    // for an intent mandate
    if (proof.via === 'owner') return Boolean(pub) && !keyRefused && !probationSignatureProblem(payload, proof) && crypto.verify(null, Buffer.from(canonical(payload)), pub, Buffer.from(proof.sig, 'base64'));
    if (proof.via === 'telegram') {
      // a Telegram owner chat paired after an owner key on probation appeared counts like that key (hands-on review 1.9.0, P1-1)
      if (probationSignatureProblem(payload, proof)) return false;
      const want = attestTelegram(payload);
      return Boolean(want) && want.length === proof.sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(proof.sig));
    }
  } catch { /* malformed signature */ }
  return false;
}

/**
 * Why a proof that does verify (a valid owner signature or Telegram attestation of `payload`) does not count while the
 * owner key is on probation (probation.js probationSignatureProblem), or null: what `grants` and `session list` call
 * "signed, not counted (probation)" instead of unsigned (hands-on review of the release head, P3-2).
 */
export function probationNotCounted(payload, proof) {
  if (!proof || typeof proof.sig !== 'string') return null;
  const why = probationSignatureProblem(payload, proof);
  if (!why) return null;
  try {
    if (proof.via === 'owner') return pub && !keyRefused && crypto.verify(null, Buffer.from(canonical(payload)), pub, Buffer.from(proof.sig, 'base64')) ? why : null;
    if (proof.via === 'telegram') { const want = attestTelegram(payload); return want && want.length === proof.sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(proof.sig)) ? why : null; }
  } catch { /* malformed signature */ }
  return null;
}

/**
 * Reads a passphrase from the controlling terminal without echo. Refuses when stdin is not a TTY. That check is a
 * usability guard, not a security boundary: it keeps passphrases out of pipes, scripts and shell history, but anything
 * that can allocate a pseudo-terminal (a few lines of Python `pty`, `script`, `expect`, an agent's terminal tool)
 * passes it. What protects the owner is that only the owner knows the passphrase.
 */
export function promptPassphrase(question = 'Owner passphrase: ') {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return Promise.reject(new Error('the owner passphrase (and an approver passphrase) is read from a terminal only (stdin is not a TTY): run this command yourself in a terminal'));
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let s = '';
    process.stderr.write(question);
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    const done = (err) => { input.setRawMode(false); input.pause(); input.removeListener('data', on); process.stderr.write('\n'); err ? reject(err) : resolve(s); };
    const on = (ch) => {
      for (let i = 0; i < ch.length; i++) {
        const c = ch[i];
        // what follows the line (typed ahead, or pasted with it) stays for the next prompt
        if (c === '\r' || c === '\n') { const rest = ch.slice(i + (c === '\r' && ch[i + 1] === '\n' ? 2 : 1)); done(); if (rest) input.unshift(rest, 'utf8'); return; }
        if (c === '\u0003') return done(new Error('cancelled'));
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1); else s += c;
      }
    };
    input.on('data', on);
  });
}
