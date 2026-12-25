// Stub of server/src/verified-verify.js for the verifier bundle (screens/verify/build.mjs). The server file ends with
// a command line entry point (top-level await, files and the network), which a browser bundle cannot hold; ledgerexport.js
// imports only these two adapters from it. They are the server's lines, character for character: test/bundle.test.mjs
// compares them with server/src/verified-verify.js.
import crypto from 'node:crypto';

export const nodeVerifyEd25519 = async (spki, msg, sig) => {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(null, Buffer.from(msg), key, Buffer.from(sig));
  } catch { return false; }
};
export const nodeSha256Hex = async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
