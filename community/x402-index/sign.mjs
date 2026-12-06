#!/usr/bin/env node
// x402 Endpoint Facts: optional Ed25519 signature over the exact bytes of index.json, written next to it as index.json.sig
// (one line: the base64 signature). A Leeway server with LEEWAY_X402_INDEX_PUBKEY set treats an index without a valid
// signature as unknown (every fact null), so whoever can change the published file cannot change what that server's
// rules see without the key.
//
// The private key never goes into CI or the repository: keep it on the owner's machine and sign after reviewing the
// index (for example after merging the workflow's pull request).
//
//   node community/x402-index/sign.mjs --keygen <new-key.pem>        # prints the public key for LEEWAY_X402_INDEX_PUBKEY
//   node community/x402-index/sign.mjs --key <key.pem> [--index site/x402-index/index.json]
//   node community/x402-index/sign.mjs --verify <base64 public key> [--index ...]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { args, isMain, SITE_DIR } from './lib.mjs';

/** The base64 SPKI DER of a public key (the format LEEWAY_X402_INDEX_PUBKEY and LEEWAY_OWNER_PUBKEY take). */
export const publicKeyB64 = (key) => (key?.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'der', type: 'spki' }).toString('base64');

/** Signs bytes with an Ed25519 private key (PEM text or KeyObject). @returns {string} base64 signature */
export function signBytes(bytes, privateKey) {
  const k = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (k.asymmetricKeyType !== 'ed25519') throw new Error('the signing key must be an Ed25519 private key (PEM, PKCS#8)');
  return crypto.sign(null, Buffer.from(bytes), k).toString('base64');
}

/** Verifies a base64 signature over bytes with a base64 SPKI Ed25519 public key. */
export function verifyBytes(bytes, sigB64, pubB64) {
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(String(pubB64).trim(), 'base64'), format: 'der', type: 'spki' });
    if (k.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(null, Buffer.from(bytes), k, Buffer.from(String(sigB64).trim(), 'base64'));
  } catch { return false; }
}

/** Writes <index>.sig for the index file as it is on disk. Refuses a key file anyone else can read (POSIX). */
export function signFile(indexFile, keyFile) {
  if (process.platform !== 'win32' && (fs.statSync(keyFile).mode & 0o077)) throw new Error(`${keyFile} is readable by other users: chmod 600 it`);
  const sig = signBytes(fs.readFileSync(indexFile), fs.readFileSync(keyFile, 'utf8'));
  fs.writeFileSync(`${indexFile}.sig`, `${sig}\n`);
  return sig;
}

if (isMain(import.meta.url)) {
  const a = args();
  const index = path.resolve(a.index ?? path.join(SITE_DIR, 'index.json'));
  if (a.keygen) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(path.resolve(a.keygen), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
    console.log(`private key written to ${a.keygen} (keep it off CI and out of the repository)`);
    console.log(`LEEWAY_X402_INDEX_PUBKEY=${publicKeyB64(publicKey)}`);
  } else if (a.key) {
    signFile(index, path.resolve(a.key));
    console.log(`signed ${path.relative(process.cwd(), index)} -> ${path.relative(process.cwd(), index)}.sig`);
  } else if (a.verify) {
    const ok = verifyBytes(fs.readFileSync(index), fs.readFileSync(`${index}.sig`, 'utf8'), a.verify);
    console.log(ok ? 'signature valid' : 'signature INVALID');
    process.exit(ok ? 0 : 1);
  } else {
    console.error('usage: sign.mjs --keygen <file> | --key <file> [--index <file>] | --verify <base64 public key> [--index <file>]');
    process.exit(2);
  }
}
