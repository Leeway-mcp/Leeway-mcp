// Leeway · treasury ledger verification in the browser (no dependencies).
// Recomputes the hash chain of site/treasury/ledger.json exactly as leeway-mcp builds it
// (server/src/policy.js): canonical JSON with sorted keys, SHA-256 over every field but `hash`,
// each entry's `prev` = the previous entry's hash, the first `prev` = 64 zeros.
// A redacted stub {seq, prev, hash, redacted: true} keeps its place in the chain, but its content
// hash cannot be recomputed: it is counted and reported, never silently trusted.
// Mirrors community/treasury/lib.mjs (the export script); community/treasury/test checks they agree.
export const SCHEMA = 'leeway-treasury-ledger/1';
export const GENESIS = '0'.repeat(64);

export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const webSha256 = async (s) => hex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const HEX64 = /^[0-9a-f]{64}$/;
export const isRedactedStub = (e) => Boolean(e) && e.redacted === true && Object.keys(e).sort().join(',') === 'hash,prev,redacted,seq';

/**
 * @param {object} doc the parsed ledger.json
 * @param {{sha256?: (s: string) => Promise<string>}} [opts] hash function (defaults to WebCrypto)
 * @returns {Promise<{ok: boolean, count: number, head: string, redacted: number, firstBadSeq?: number, error?: string}>}
 */
export async function verifyLedgerDoc(doc, { sha256 = webSha256 } = {}) {
  const fail = (error, extra = {}) => ({ ok: false, count: 0, head: GENESIS, redacted: 0, error, ...extra });
  if (!doc || typeof doc !== 'object') return fail('not a JSON object');
  if (doc.schema !== SCHEMA) return fail(`schema is not ${SCHEMA}`);
  if (!Array.isArray(doc.entries)) return fail('entries is not a list');
  let prev = GENESIS, redacted = 0;
  const n = doc.entries.length;
  for (let i = 0; i < n; i++) {
    const e = doc.entries[i];
    const stub = isRedactedStub(e);
    let why = !e || typeof e !== 'object' || Array.isArray(e) ? 'entry is not an object'
      : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${e.seq}`
      : e.prev !== prev ? 'prev does not match the hash of the previous entry'
      : typeof e.hash !== 'string' || !HEX64.test(e.hash) ? 'hash is not 64 hex characters'
      : null;
    if (!why && !stub) {
      const { hash, ...rest } = e;
      if (await sha256(canonical(rest)) !== hash) why = 'hash does not match the entry';
    }
    if (why) return { ok: false, count: n, head: prev, redacted, firstBadSeq: i + 1, error: why };
    if (stub) redacted++;
    prev = e.hash;
  }
  if (doc.count !== n) return { ok: false, count: n, head: prev, redacted, error: `count says ${doc.count}, the file has ${n} entries` };
  if (doc.head !== prev) return { ok: false, count: n, head: prev, redacted, error: 'head does not match the last entry' };
  if (doc.redacted !== redacted) return { ok: false, count: n, head: prev, redacted, error: `redacted says ${doc.redacted}, the file has ${redacted}` };
  return { ok: true, count: n, head: prev, redacted };
}
