// Crypto for the passport verifier, the same checks server/src/passport.js makes with Node's crypto:
//   - WebCrypto Ed25519 and SHA-256 where the web view has them (checked once against RFC 8032 test vector 1, so a
//     web view that names Ed25519 but does not verify it is not trusted);
//   - otherwise the app engine's plain-JS Ed25519 and SHA-256 (engine/runtime.js, RFC 8032), loaded only then.
// Nothing here talks to a server.
import { webCryptoAdapters } from './passport-core.js';

const hex = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));
// RFC 8032 section 7.1, TEST 1: public key, empty message, signature
const T1_SPKI = hex('302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
const T1_SIG = hex('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');

/** Does this WebCrypto verify Ed25519 correctly (a good signature passes, a flipped one fails)? */
export async function webCryptoWorks(subtle) {
  if (!subtle) return false;
  try {
    const a = webCryptoAdapters(subtle);
    const bad = T1_SIG.slice(); bad[0] ^= 1;
    return (await a.verifyEd25519(T1_SPKI, new Uint8Array(0), T1_SIG)) === true && (await a.verifyEd25519(T1_SPKI, new Uint8Array(0), bad)) === false
      && (await a.sha256Hex(new Uint8Array(0))) === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  } catch { return false; }
}

/** The plain-JS adapters (engine/runtime.js). `load` imports the module (tests pass their own). */
export async function engineAdapters(load = () => import('../../engine/runtime.js')) {
  const R = await load();
  const c = R.createRuntime().modules['node:crypto'];
  const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return {
    verifyEd25519: async (spki, msg, sig) => { try { return Boolean(c.verify(null, msg, { key: spki, format: 'der', type: 'spki' }, sig)); } catch { return false; } },
    sha256Hex: async (bytes) => toHex(R.sha256(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))),
  };
}

let cached = null;
/**
 * The adapters this device uses: { verifyEd25519, sha256Hex, via: 'webcrypto' | 'engine' }. Cached per page.
 * opts.subtle / opts.load for tests; opts.fresh skips the cache.
 */
export function adapters({ subtle = globalThis.crypto?.subtle, load, fresh = false } = {}) {
  if (cached && !fresh) return cached;
  const p = (async () => {
    if (await webCryptoWorks(subtle)) return { ...webCryptoAdapters(subtle), via: 'webcrypto' };
    return { ...(await engineAdapters(load)), via: 'engine' };
  })();
  if (!fresh) cached = p.catch((e) => { cached = null; throw e; });
  return p;
}
