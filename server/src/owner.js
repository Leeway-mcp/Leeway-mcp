// Owner approval key: proves that an approval or a spend grant really came from the owner, not from
// any process that can run the CLI or write files as the server's OS user (a coding agent with a shell).
//
//   leeway-mcp owner-key init     creates an Ed25519 key pair. The private key is encrypted with the
//                                 owner's passphrase (scrypt + AES-256-GCM); the passphrase is only ever
//                                 read from a terminal, never from arguments or the environment.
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

/** SHA-256 of the SPKI DER of a base64 public key, as colon-separated hex: compare it out of band. */
export const ownerKeyFingerprint = (b64) => crypto.createHash('sha256').update(Buffer.from(String(b64).trim(), 'base64')).digest('hex').toUpperCase().match(/../g).join(':');
/** Where the pinned key came from: the environment pin or the key file path. */
export const ownerKeySource = () => (env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY (environment)' : ownerKeyFile);
/** True when decisions must be signed. */
export const ownerKeyConfigured = () => Boolean(pub);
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
  if (file === ownerKeyFile && !env.LEEWAY_OWNER_PUBKEY) pub = loadPublic();
  return { file, publicKey: out.publicKey };
}

/**
 * The `leeway-mcp owner-key init` flow: asks for a new passphrase twice on the terminal and creates the
 * key. Used by the CLI command and by the `init` wizard. `prompt` is injectable for tests.
 */
export async function initOwnerKeyInteractive(prompt = promptPassphrase) {
  if (ownerKeyConfigured()) throw new Error(`an owner key is already configured (${env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY' : ownerKeyFile})`);
  const pass = await prompt('New owner passphrase (10+ chars): ');
  if (typeof pass !== 'string' || pass.length < 10) throw new Error('the passphrase must be at least 10 characters');
  if (pass !== await prompt('Repeat it: ')) throw new Error('the passphrases differ');
  return initOwnerKey(pass);
}

/**
 * Decrypts any key file in the owner key format (team approvals: an approver's own key) without comparing it with the
 * owner key. Throws on a wrong passphrase.
 */
export function unlockKeyFile(passphrase, file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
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
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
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
const tgKey = () => (env.LEEWAY_TELEGRAM_BOT_TOKEN ? crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(env.LEEWAY_TELEGRAM_BOT_TOKEN).digest() : null);
export const attestTelegram = (payload) => { const k = tgKey(); return k ? crypto.createHmac('sha256', k).update(canonical(payload)).digest('base64') : null; };

/** Signs a payload for one decision channel: `signer` is an owner private key, or 'telegram'. */
export function proofFor(signer, payload) {
  if (signer === 'telegram') { const sig = attestTelegram(payload); return sig ? { via: 'telegram', sig } : null; }
  if (signer && typeof signer === 'object') return { via: 'owner', sig: signAsOwner(signer, payload) };
  return null;
}

/** True when `proof` ({via, sig}) is a valid owner signature or Telegram attestation of `payload`. */
export function verifyProof(payload, proof) {
  if (!proof || typeof proof.sig !== 'string') return false;
  try {
    if (proof.via === 'owner') return Boolean(pub) && crypto.verify(null, Buffer.from(canonical(payload)), pub, Buffer.from(proof.sig, 'base64'));
    if (proof.via === 'telegram') {
      const want = attestTelegram(payload);
      return Boolean(want) && want.length === proof.sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(proof.sig));
    }
  } catch { /* malformed signature */ }
  return false;
}

/**
 * Reads a passphrase from the controlling terminal without echo. Refuses when stdin is not a TTY, so a
 * script, a pipe or an agent's shell tool cannot feed it.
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
      for (const c of ch) {
        if (c === '\r' || c === '\n') return done();
        if (c === '\u0003') return done(new Error('cancelled'));
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1); else s += c;
      }
    };
    input.on('data', on);
  });
}
