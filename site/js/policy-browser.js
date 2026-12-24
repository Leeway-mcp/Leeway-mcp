// The Leeway policy file engine in the browser. policy-core.js and hosts-core.js are byte-for-byte copies of the
// server's (server/src, `npm run sync-site`, checked in `npm test` and CI) and policy-data.js is generated from the
// server's own chain list, Public Suffix List and templates. This file only supplies what Node gives the server:
//   domainToASCII   the WHATWG URL host parser (node:url's domainToASCII is the same parser on a ws:// URL)
//   toFunctionSelector   keccak-256 of a normalised function signature (viem on the server)
// server/test/policy-playground.js runs this module in Node and checks it against server/src decision by decision.
import { createCanon, createMerchantPatterns } from './hosts-core.js';
import { createPolicyCore } from './policy-core.js';
import { CHAIN_NAMES, LATE_CHAINS, TEMPLATES, PSL_TEXT } from './policy-data.js';

export * from './policy-core.js';
export { CHAIN_NAMES, TEMPLATES };

/** The ASCII form of a host label, '' when the URL parser refuses it. */
export function domainToASCII(s) {
  try { return new URL(`ws://${s}`).hostname; } catch { return ''; }
}

/* ---------------- keccak-256 (the original Keccak padding Ethereum uses, not SHA-3) ---------------- */
const M64 = (1n << 64n) - 1n;
const RC = (() => {
  const out = [];
  let R = 1n;
  for (let i = 0; i < 24; i++) {
    let t = 0n;
    for (let j = 0; j < 7; j++) {
      R = ((R << 1n) ^ ((R >> 7n) * 0x71n)) % 256n;
      if (R & 2n) t ^= 1n << ((1n << BigInt(j)) - 1n);
    }
    out.push(t);
  }
  return out;
})();
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
function keccakF(A) {
  const C = new Array(5), B = new Array(25);
  for (let r = 0; r < 24; r++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 25; y += 5) A[y + x] ^= D; }
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x + 5 * y]);
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) A[y + x] = B[y + x] ^ ((~B[y + ((x + 1) % 5)] & M64) & B[y + ((x + 2) % 5)]);
    A[0] ^= RC[r];
  }
}
/** keccak-256 of bytes, as 32 bytes. */
export function keccak256(bytes) {
  const rate = 136;
  const A = new Array(25).fill(0n);
  const p = new Uint8Array(Math.floor(bytes.length / rate) * rate + rate);
  p.set(bytes);
  p[bytes.length] ^= 0x01;
  p[p.length - 1] ^= 0x80;
  for (let off = 0; off < p.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let v = 0n;
      for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(p[off + i * 8 + b]);
      A[i] ^= v;
    }
    keccakF(A);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) { let v = A[i]; for (let b = 0; b < 8; b++) { out[i * 8 + b] = Number(v & 0xffn); v >>= 8n; } }
  return out;
}

// viem 2.x normalizeSignature (MIT, github.com/wevm/viem, src/utils/hash/normalizeSignature.ts), unchanged in behaviour:
// drops "function " and parameter names, keeps the definition up to its closing parenthesis.
function normalizeSignature(signature) {
  let active = true, current = '', level = 0, result = '', valid = false;
  for (let i = 0; i < signature.length; i++) {
    const char = signature[i];
    if (['(', ')', ','].includes(char)) active = true;
    if (char === '(') level++;
    if (char === ')') level--;
    if (!active) continue;
    if (level === 0) {
      if (char === ' ' && ['event', 'function', 'error', ''].includes(result)) result = '';
      else {
        result += char;
        if (char === ')') { valid = true; break; }
      }
      continue;
    }
    if (char === ' ') {
      if (!current.endsWith(',') && !current.endsWith('(')) { current = ''; active = false; }
      continue;
    }
    result += char;
    current += char;
  }
  if (!valid) throw new Error('Unable to normalize signature.');
  return result;
}
/** The 4-byte selector of a function signature, as viem's toFunctionSelector gives it ("0xa9059cbb"). */
export function toFunctionSelector(sig) {
  const h = keccak256(new TextEncoder().encode(normalizeSignature(sig)));
  return '0x' + [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** sha256 of a string as lower-case hex (WebCrypto), for the canonical form's hash `policy check` prints. */
export async function sha256Hex(text) {
  const d = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const hosts = { ...createCanon(domainToASCII), ...createMerchantPatterns({ domainToASCII, pslText: PSL_TEXT }) };
/** The engine: validatePolicy, parsePolicy, normAction, matchRule, applyRules, entryContext, methodSelector, fixtureInput, checkCase. */
export const engine = createPolicyCore({
  chains: CHAIN_NAMES,
  lateChains: LATE_CHAINS,
  canonCounterparty: hosts.canonCounterparty,
  counterpartyEntryError: hosts.counterpartyEntryError,
  normSessionMerchant: hosts.normSessionMerchant,
  sessionMerchantMatches: hosts.sessionMerchantMatches,
  toFunctionSelector,
  maxBytes: 64 * 1024, // MAX_CONFIG_BYTES (server/src/configfile.js); the parity test checks they are equal
});
